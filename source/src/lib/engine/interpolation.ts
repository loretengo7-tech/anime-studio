/**
 * ANIME STUDIO — AI Frame Interpolation (Twixtor-style engine, GPU)
 *
 * REAL motion-compensated interpolation — not duplicated frames or CSS tricks:
 *  1. Samples source frames at high density (seek-based extraction)
 *  2. Estimates DENSE optical flow between adjacent frames on the GPU using a
 *     multi-scale (pyramidal) Horn–Schunck solver — WebGL1-compatible
 *     (RGBA8 ping-pong, works on iOS Safari / SwiftShader)
 *  3. Estimates backward flow (B→A) as well, enabling forward-backward
 *     consistency checks for occlusion-aware synthesis
 *  4. Synthesizes in-between frames on the GPU: bidirectional backward warp
 *     with motion-weighted, occlusion-fallback blending, at up to preview res
 *
 * Falls back to CPU block matching when WebGL is unavailable.
 * Runs entirely on-device. Designed to be swappable with a cloud RAFT/VFI
 * backend for higher quality (see /api/jobs).
 *
 * Honest classification: motion-compensated interpolation (Horn–Schunck) —
 * dramatically smoother than frame blending, not yet RIFE/Twixtor-quality.
 */
import type { VideoClip, ProjectDoc, SmoothInterpMarker } from './types'
import { mediaManager } from '../media/mediaManager'

export type InterpQuality = 'fast' | 'balanced' | 'quality'

export interface InterpProgress {
  phase: 'extract' | 'flow' | 'ready'
  progress: number // 0..1
  message: string
}

interface SampleFrame {
  time: number
  data: Float32Array // luminance at working res (CPU fallback + analysis)
  rgba: ImageBitmap | HTMLCanvasElement
  w: number
  h: number
}

interface FlowPair {
  /** Encoded RGBA8 forward flow A→B (dx,dy packed), store-grid resolution. */
  fwd: Uint8Array
  /** Encoded RGBA8 backward flow B→A. */
  bwd: Uint8Array
  gw: number
  gh: number
  maxFlow: number
  t0: number
  t1: number
  /** Decoded forward flow for the CPU fallback path (grid res). */
  cpuFx?: Float32Array
  cpuFy?: Float32Array
  cpuValid?: Float32Array
}

export interface InterpSession {
  clipId: string
  inPoint: number
  endPoint: number
  workingW: number
  workingH: number
  quality: InterpQuality
  frames: SampleFrame[]
  status: 'extracting' | 'analyzing' | 'ready' | 'error'
  progress: number
  error?: string
  engine: 'gpu' | 'cpu'
  /** Get the interpolated frame for an exact source time, or null. */
  getFrame(sourceTime: number): HTMLCanvasElement | ImageBitmap | null
  /** True when getFrame can serve this source time from memory. */
  covers(sourceTime: number): boolean
  /** real frames per second of the stored frames */
  fps: number
  dispose(): void
}

// ---------------------------------------------------------------------------
// Quality tiers (memory-aware for iPhone)
// ---------------------------------------------------------------------------

interface QualityTier {
  workMaxDim: number
  maxSamples: number
  levels: number
  iterations: number
  outMaxDim: number
  maxOutCache: number
}

const TIERS: Record<InterpQuality, QualityTier> = {
  fast: { workMaxDim: 384, maxSamples: 36, levels: 3, iterations: 6, outMaxDim: 640, maxOutCache: 20 },
  balanced: { workMaxDim: 512, maxSamples: 44, levels: 4, iterations: 10, outMaxDim: 848, maxOutCache: 28 },
  quality: { workMaxDim: 640, maxSamples: 52, levels: 5, iterations: 16, outMaxDim: 1024, maxOutCache: 36 },
}

/** Flow encode scale: px → byte offset. One byte covers ±64 px at store res. */
const FLOW_BYTE_SCALE = 64

// ---------------------------------------------------------------------------
// GPU optical flow estimator (multi-scale Horn–Schunck, WebGL1-safe)
// ---------------------------------------------------------------------------

const FLOW_VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

/**
 * Flow is stored 16-bit per component in RGBA8: rg = high byte, ba = low byte, range ±scale px.
 * (8-bit storage quantised to 0.5 px: Horn–Schunck updates smaller than that were lost and the
 * solver stalled.) Decode is linear in the bytes, so bilinear filtering stays exact.
 * Zero flow = bytes [128, 128, 0, 0].
 */
const HS_HELPERS = `
vec2 decodeFlow(vec4 px, float scale) {
  vec2 n = px.rg * 255.0 * 256.0 + px.ba * 255.0;
  return (n / 32768.0 - 1.0) * scale;
}
vec4 encodeFlow(vec2 f, float scale) {
  vec2 n = clamp((f / scale + 1.0) * 32768.0, 0.0, 65535.0);
  vec2 hi = floor(n / 256.0);
  vec2 lo = n - hi * 256.0;
  return vec4(hi / 255.0, lo / 255.0);
}
`
/** CPU-side zero flow texture (see HS_HELPERS encoding). */
function zeroFlow(w: number, h: number): Uint8Array {
  const z = new Uint8Array(4 * w * h)
  for (let i = 0; i < z.length; i += 4) { z[i] = 128; z[i + 1] = 128 }
  return z
}

/**
 * One Horn–Schunck iteration.
 *  u_texA: frame A luma   u_texB: frame B luma
 *  u_flow: current flow (A→B, px at this level)
 *  u_scale: px-per-byte encode scale   u_alpha2: smoothness coefficient
 */
const HS_FRAG = `
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform sampler2D u_flow;
uniform vec2 u_res;
uniform float u_scale;
uniform float u_alpha2;
uniform float u_lambda;
${HS_HELPERS}
float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
void main() {
  vec2 px = 1.0 / u_res;
  vec2 f = decodeFlow(texture2D(u_flow, v_uv), u_scale);
  // warp B by current estimate
  float b = lum(texture2D(u_texB, clamp(v_uv + f * px, vec2(0.001), vec2(0.999))).rgb);
  float a = lum(texture2D(u_texA, v_uv).rgb);
  float it = (b - a) * 255.0;
  // derivatives of the WARPED second frame (linearisation point of the warping scheme;
  // using A's gradient here made the iteration diverge on large motion)
  vec2 w = v_uv + f * px;
  float ax1 = 0.5 * (lum(texture2D(u_texB, clamp(w + vec2(px.x, 0.0), vec2(0.001), vec2(0.999))).rgb) + lum(texture2D(u_texA, clamp(v_uv + vec2(px.x, 0.0), vec2(0.001), vec2(0.999))).rgb));
  float ax0 = 0.5 * (lum(texture2D(u_texB, clamp(w - vec2(px.x, 0.0), vec2(0.001), vec2(0.999))).rgb) + lum(texture2D(u_texA, clamp(v_uv - vec2(px.x, 0.0), vec2(0.001), vec2(0.999))).rgb));
  float ay1 = 0.5 * (lum(texture2D(u_texB, clamp(w + vec2(0.0, px.y), vec2(0.001), vec2(0.999))).rgb) + lum(texture2D(u_texA, clamp(v_uv + vec2(0.0, px.y), vec2(0.001), vec2(0.999))).rgb));
  float ay0 = 0.5 * (lum(texture2D(u_texB, clamp(w - vec2(0.0, px.y), vec2(0.001), vec2(0.999))).rgb) + lum(texture2D(u_texA, clamp(v_uv - vec2(0.0, px.y), vec2(0.001), vec2(0.999))).rgb));
  // per-pixel gradients in 0..255 intensity units (flow is in px of this level)
  float ix = (ax1 - ax0) * 0.5 * 255.0;
  float iy = (ay1 - ay0) * 0.5 * 255.0;
  // smoothness: weighted average of neighbors (Laplacian term)
  vec2 fn = decodeFlow(texture2D(u_flow, clamp(v_uv + vec2(px.x, 0.0), vec2(0.001), vec2(0.999))), u_scale);
  vec2 fs = decodeFlow(texture2D(u_flow, clamp(v_uv - vec2(px.x, 0.0), vec2(0.001), vec2(0.999))), u_scale);
  vec2 fe = decodeFlow(texture2D(u_flow, clamp(v_uv + vec2(0.0, px.y), vec2(0.001), vec2(0.999))), u_scale);
  vec2 fw = decodeFlow(texture2D(u_flow, clamp(v_uv - vec2(0.0, px.y), vec2(0.001), vec2(0.999))), u_scale);
  vec2 favg = (fn + fs + fe + fw) * 0.25;
  vec2 inc = favg - f;
  float denom = u_alpha2 + ix * ix + iy * iy;
  // classic HS: linearise the (warped) brightness constancy around the smoothed estimate
  float itAvg = it + ix * inc.x + iy * inc.y;
  // the data term may move a vector at most 1 px per iteration: on thin high-contrast details
  // (line art, a bright bar on black) the linearisation is only valid that close, and an
  // unbounded step made the field run away (tens of px in the wrong direction)
  vec2 dstep = vec2(ix, iy) * itAvg / max(denom, 1e-4);
  float dl = length(dstep);
  if (dl > 1.0) dstep /= dl;
  vec2 upd = inc - u_lambda * dstep;
  gl_FragColor = encodeFlow(f + upd, u_scale);
}
`

/** Downsample 4x (box filter) — builds the pyramid. */
const DOWN_FRAG = `
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_outRes;
void main() {
  vec2 px = 1.0 / u_outRes;
  vec3 acc = vec3(0.0);
  acc += texture2D(u_tex, v_uv + px * vec2(-0.5, -0.5)).rgb;
  acc += texture2D(u_tex, v_uv + px * vec2(0.5, -0.5)).rgb;
  acc += texture2D(u_tex, v_uv + px * vec2(-0.5, 0.5)).rgb;
  acc += texture2D(u_tex, v_uv + px * vec2(0.5, 0.5)).rgb;
  gl_FragColor = vec4(acc * 0.25, 1.0);
}
`

/** Upsample flow 2x (bilinear). scale doubles toward finer levels. */
const UPFLOW_FRAG = `
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_flow;
uniform float u_scaleIn;
uniform float u_scaleOut;
${HS_HELPERS}
void main() {
  vec2 f = decodeFlow(texture2D(u_flow, v_uv), u_scaleIn);
  gl_FragColor = encodeFlow(f * 2.0, u_scaleOut);
}
`

/** Render final flow (at working res) down to the storage grid. */
const STORE_FRAG = `
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_flow;
${HS_HELPERS}
void main() {
  vec2 f = decodeFlow(texture2D(u_flow, v_uv), ${FLOW_BYTE_SCALE}.0);
  gl_FragColor = encodeFlow(f, ${FLOW_BYTE_SCALE}.0);
}
`

const QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])

class GLCtx {
  gl: WebGLRenderingContext
  private progs = new Map<string, WebGLProgram>()
  private locs = new Map<string, Record<string, WebGLUniformLocation | null>>()
  private fbo: WebGLFramebuffer
  private buf: WebGLBuffer | null = null

  constructor(preserve = false) {
    const cv = document.createElement('canvas')
    const gl = (cv.getContext('webgl', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: preserve }) ||
      cv.getContext('experimental-webgl')) as WebGLRenderingContext
    if (!gl) throw new Error('no-webgl')
    this.gl = gl
    this.fbo = gl.createFramebuffer()!
  }

  program(key: string, frag: string): WebGLProgram {
    const gl = this.gl
    let p = this.progs.get(key)
    if (p) return p
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!
      gl.shaderSource(sh, src)
      gl.compileShader(sh)
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(`flow shader compile (${key}): ${gl.getShaderInfoLog(sh)?.slice(0, 300)}`)
      }
      return sh
    }
    p = gl.createProgram()!
    gl.attachShader(p, compile(gl.VERTEX_SHADER, FLOW_VERT))
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, frag))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(`flow link (${key}): ${gl.getProgramInfoLog(p)?.slice(0, 300)}`)
    }
    this.progs.set(key, p)
    return p
  }

  private locsFor(p: WebGLProgram): Record<string, WebGLUniformLocation | null> {
    const rec: Record<string, WebGLUniformLocation | null> = {}
    const n = this.gl.getProgramParameter(p, this.gl.ACTIVE_UNIFORMS) as number
    for (let i = 0; i < n; i++) {
      const info = this.gl.getActiveUniform(p, i)
      if (!info) continue
      rec[info.name] = this.gl.getUniformLocation(p, info.name)
    }
    return rec
  }

  makeTex(w = 0, h = 0): WebGLTexture {
    const gl = this.gl
    const tex = gl.createTexture()!
    if (w > 0 && h > 0) {
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    }
    return tex
  }

  /** Upload pixels into an existing texture on any unit. */
  upload(tex: WebGLTexture, data: TexImageSource | Uint8Array, w: number, h: number, filter?: number): void {
    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D, tex)
    if (data instanceof Uint8Array) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, data as TexImageSource)
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter ?? gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter ?? gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  /** Render `frag` into `target` (w×h). Input textures must be bound by setup. */
  renderTo(frag: string, key: string, target: WebGLTexture, w: number, h: number, setup: (p: WebGLProgram, L: Record<string, WebGLUniformLocation | null>) => void): void {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0)
    gl.viewport(0, 0, w, h)
    const p = this.program(key, frag)
    gl.useProgram(p)
    if (!this.buf) {
      this.buf = gl.createBuffer()!
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf)
      gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW)
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf)
    const aPos = gl.getAttribLocation(p, 'a_pos')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
    setup(p, this.locsFor(p))
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  readPixels(w: number, h: number): Uint8Array {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    const out = new Uint8Array(w * h * 4)
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return out
  }

  dispose() {
    const gl = this.gl
    gl.deleteFramebuffer(this.fbo)
    if (this.buf) gl.deleteBuffer(this.buf)
    for (const p of this.progs.values()) gl.deleteProgram(p)
    const ext = gl.getExtension('WEBGL_lose_context')
    ext?.loseContext()
  }
}

/**
 * Estimate dense flow A→B (and B→A) with pyramidal Horn–Schunck.
 * Per-direction: coarse-to-fine — flow is initialized to 0 at the coarsest
 * level, refined per level, upsampled ×2 into the next finer level.
 * Returns encoded RGBA8 flow fields at the storage grid (≤200px wide).
 */
function estimateFlowGPU(
  gpu: GLCtx,
  a: SampleFrame,
  b: SampleFrame,
  tier: QualityTier,
  scratch: FlowScratch
): { fwd: Uint8Array; bwd: Uint8Array; gw: number; gh: number; maxFlow: number } {
  const gl = gpu.gl
  const W = a.w, H = a.h

  // ---- upload full-res frame pair (reused textures)
  // frames may be stored larger than the working res (slow-mo sessions keep full-size bitmaps):
  // the flow is always estimated at the working size
  const drawToCanvas = (f: SampleFrame) => {
    const c = scratch.up ?? document.createElement('canvas')
    scratch.up = c
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H }
    c.getContext('2d')!.drawImage(f.rgba as CanvasImageSource, 0, 0, W, H)
    return c
  }
  gpu.upload(scratch.texA0, drawToCanvas(a), W, H, gl.NEAREST)
  gpu.upload(scratch.texB0, drawToCanvas(b), W, H, gl.NEAREST)

  // ---- pyramid levels (finest → coarsest)
  const levels: { w: number; h: number }[] = [{ w: W, h: H }]
  for (let i = 1; i < tier.levels; i++) {
    const p = levels[i - 1]
    levels.push({ w: Math.max(8, Math.floor(p.w / 2)), h: Math.max(8, Math.floor(p.h / 2)) })
  }

  // scale: byte range ±(64·2^li) px at level li — precision tradeoff per level
  const scaleAt = (li: number) => FLOW_BYTE_SCALE * Math.pow(2, li)

  // ---- build frame pyramid textures
  for (const frameKey of ['A', 'B'] as const) {
    let src = frameKey === 'A' ? scratch.texA0 : scratch.texB0
    for (let li = 1; li < levels.length; li++) {
      const l = levels[li]
      const dst = frameKey === 'A' ? scratch.texA[li] : scratch.texB[li]
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, src)
      gpu.renderTo(DOWN_FRAG, 'down', dst, l.w, l.h, (_p, L) => {
        gl.uniform1i(L['u_tex']!, 0)
        gl.uniform2f(L['u_outRes']!, l.w, l.h)
      })
      src = dst
    }
  }

  const gw = Math.min(200, W)
  const gh = Math.min(200, H)

  const runDir = (dir: 'fwd' | 'bwd'): Uint8Array => {
    const texFinest = dir === 'fwd' ? scratch.texA0 : scratch.texB0
    const texOther = dir === 'fwd' ? scratch.texB0 : scratch.texA0

    // Each pyramid level has its OWN pair of flow textures at that level's exact size.
    // (Sharing two full-size textures across levels rendered coarse levels into a corner
    // while sampling the whole texture — the flow came out as garbage.)
    let flowCur: WebGLTexture = scratch.flowL[levels.length - 1][0]
    for (let li = levels.length - 1; li >= 0; li--) {
      const l = levels[li]
      const scale = scaleAt(li)
      let src = scratch.flowL[li][0], dst = scratch.flowL[li][1]
      if (li === levels.length - 1) {
        // coarsest: zero-init flow
        gpu.upload(src, zeroFlow(l.w, l.h), l.w, l.h, gl.LINEAR)
      } else {
        // upsample flow from the coarser level (×2 in px)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, flowCur)
        const scaleIn = scaleAt(li + 1)
        const scaleOut = scaleAt(li)
        gpu.renderTo(UPFLOW_FRAG, 'upflow', src, l.w, l.h, (_p, L) => {
          gl.uniform1i(L['u_flow']!, 0)
          gl.uniform1f(L['u_scaleIn']!, scaleIn)
          gl.uniform1f(L['u_scaleOut']!, scaleOut)
        })
      }
      // bind frame textures for this level
      const texFirst = li === 0 ? texFinest : (dir === 'fwd' ? scratch.texA[li] : scratch.texB[li])
      const texSecond = li === 0 ? texOther : (dir === 'fwd' ? scratch.texB[li] : scratch.texA[li])
      // coarse levels are tiny and carry the large motion: iterate them much more (HS converges slowly)
      const iters = Math.max(4, Math.round(tier.iterations * (li === 0 ? 1.5 : 4)))
      for (let it = 0; it < iters; it++) {
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, texFirst)
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, texSecond)
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, src)
        gpu.renderTo(HS_FRAG, 'hs', dst, l.w, l.h, (_p, L) => {
          gl.uniform1i(L['u_texA']!, 0)
          gl.uniform1i(L['u_texB']!, 1)
          gl.uniform1i(L['u_flow']!, 2)
          gl.uniform2f(L['u_res']!, l.w, l.h)
          gl.uniform1f(L['u_scale']!, scale)
          gl.uniform1f(L['u_alpha2']!, 400.0)
          gl.uniform1f(L['u_lambda']!, 1.0)
        })
        const t = src
        src = dst
        dst = t
      }
      flowCur = src
    }

    // final flow is at working res in flowCur — store to grid
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, flowCur)
    const storeTex = dir === 'fwd' ? scratch.storeF : scratch.storeB
    gpu.renderTo(STORE_FRAG, 'store', storeTex, gw, gh, (_p, L) => {
      gl.uniform1i(L['u_flow']!, 0)
    })
    return gpu.readPixels(gw, gh)
  }

  // No row flip: frames are uploaded without UNPACK_FLIP_Y, so texture row 0 = image top and
  // readPixels row 0 = the same row. The stored grid is re-uploaded as-is for synthesis, so it
  // must keep this order (flipping it mirrored the motion field vertically → ghost images).
  const fwd = runDir('fwd')
  const bwd = runDir('bwd')
  fbConsistency(fwd, bwd, gw, gh, W, H)
  return { fwd, bwd, gw, gh, maxFlow: FLOW_BYTE_SCALE }
}

/**
 * Forward/backward consistency on the stored grids. A vector whose round trip A→B→A does not
 * come back (thin bright lines, flat areas next to fast motion…) is replaced by the reverse
 * field's answer when that one is consistent, else by its valid neighbours. One run-away vector
 * used to bend or smear a whole detail of the in-between frame.
 */
export function fbConsistency(fwd: Uint8Array, bwd: Uint8Array, gw: number, gh: number, W: number, H: number) {
  const n = gw * gh
  if (fwd.length < n * 4 || bwd.length < n * 4) return
  const S = FLOW_BYTE_SCALE
  const dec = (a: Uint8Array): [Float32Array, Float32Array] => {
    const x = new Float32Array(n), y = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const o = i * 4
      x[i] = ((a[o] * 256 + a[o + 2]) / 32768 - 1) * S
      y[i] = ((a[o + 1] * 256 + a[o + 3]) / 32768 - 1) * S
    }
    return [x, y]
  }
  const enc = (a: Uint8Array, x: Float32Array, y: Float32Array) => {
    for (let i = 0; i < n; i++) {
      const o = i * 4
      const nx = Math.max(0, Math.min(65535, Math.round((x[i] / S + 1) * 32768)))
      const ny = Math.max(0, Math.min(65535, Math.round((y[i] / S + 1) * 32768)))
      a[o] = nx >> 8; a[o + 2] = nx & 255
      a[o + 1] = ny >> 8; a[o + 3] = ny & 255
    }
  }
  const sx = gw / W, sy = gh / H
  // bilinear sample of a field at grid coordinates (cell centres = integers)
  const samp = (fx: Float32Array, fy: Float32Array, gx: number, gy: number): [number, number] => {
    gx = Math.max(0, Math.min(gw - 1, gx)); gy = Math.max(0, Math.min(gh - 1, gy))
    const x0 = Math.floor(gx), y0 = Math.floor(gy), x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1)
    const tx = gx - x0, ty = gy - y0
    const i00 = y0 * gw + x0, i10 = y0 * gw + x1, i01 = y1 * gw + x0, i11 = y1 * gw + x1
    return [
      (fx[i00] * (1 - tx) + fx[i10] * tx) * (1 - ty) + (fx[i01] * (1 - tx) + fx[i11] * tx) * ty,
      (fy[i00] * (1 - tx) + fy[i10] * tx) * (1 - ty) + (fy[i01] * (1 - tx) + fy[i11] * tx) * ty,
    ]
  }
  const consistent = (ux: number, uy: number, vx: Float32Array, vy: Float32Array, gx: number, gy: number) => {
    const [rx, ry] = samp(vx, vy, gx + ux * sx, gy + uy * sy)
    return Math.hypot(ux + rx, uy + ry) <= 0.9 + 0.2 * Math.hypot(ux, uy)
  }
  const fix = (ux: Float32Array, uy: Float32Array, vx: Float32Array, vy: Float32Array): [Float32Array, Float32Array] => {
    const ox = ux.slice(), oy = uy.slice()
    let bad = new Uint8Array(n)
    let nBad = 0
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const i = gy * gw + gx
      if (consistent(ux[i], uy[i], vx, vy, gx, gy)) continue
      // invert the reverse field: u(x) = p − x where p + v(p) = x (fixed point, from −v(x))
      let cx = -vx[i], cy = -vy[i]
      let ok = consistent(cx, cy, vx, vy, gx, gy)
      for (let it = 0; it < 4 && !ok; it++) {
        const [rx, ry] = samp(vx, vy, gx + cx * sx, gy + cy * sy)
        cx = -rx; cy = -ry
        ok = consistent(cx, cy, vx, vy, gx, gy)
      }
      if (ok) { ox[i] = cx; oy[i] = cy; continue }
      bad[i] = 1; nBad++
    }
    // fill what is left from the valid neighbourhood (grows inwards a ring per pass)
    for (let pass = 0; pass < 12 && nBad > 0; pass++) {
      const next = bad.slice()
      for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
        const i = gy * gw + gx
        if (!bad[i]) continue
        let ax = 0, ay = 0, c = 0
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const x = gx + dx, y = gy + dy
          if (x < 0 || y < 0 || x >= gw || y >= gh) continue
          const j = y * gw + x
          if (bad[j]) continue
          ax += ox[j]; ay += oy[j]; c++
        }
        if (c) { ox[i] = ax / c; oy[i] = ay / c; next[i] = 0; nBad-- }
      }
      bad = next
    }
    for (let i = 0; i < n; i++) if (bad[i]) { ox[i] = 0; oy[i] = 0 }
    return [ox, oy]
  }
  const [fx, fy] = dec(fwd), [bx, by] = dec(bwd)
  const [nfx, nfy] = fix(fx, fy, bx, by)
  const [nbx, nby] = fix(bx, by, fx, fy)
  enc(fwd, nfx, nfy)
  enc(bwd, nbx, nby)
}

/** Persistent GPU scratch for a session (allocated once, reused per pair). */
interface FlowScratch {
  texA0: WebGLTexture
  texB0: WebGLTexture
  texA: WebGLTexture[]
  texB: WebGLTexture[]
  flowL: [WebGLTexture, WebGLTexture][]
  storeF: WebGLTexture
  storeB: WebGLTexture
  forW: number
  forH: number
  levels: number
  /** reusable 2D canvas for the working-size upload */
  up?: HTMLCanvasElement
}

function freeScratch(gl: WebGLRenderingContext, s: FlowScratch | null) {
  if (!s) return
  for (const t of [s.texA0, s.texB0, ...s.flowL.flat(), s.storeF, s.storeB, ...s.texA, ...s.texB]) if (t) gl.deleteTexture(t)
}

function makeScratch(gpu: GLCtx, W: number, H: number, levels: number, gridW: number, gridH: number): FlowScratch {
  const s: FlowScratch = {
    texA0: gpu.makeTex(W, H),
    texB0: gpu.makeTex(W, H),
    texA: [],
    texB: [],
    flowL: [[gpu.makeTex(W, H), gpu.makeTex(W, H)]],
    storeF: gpu.makeTex(gridW, gridH),
    storeB: gpu.makeTex(gridW, gridH),
    forW: W,
    forH: H,
    levels,
  }
  let w = W, h = H
  for (let i = 1; i < levels; i++) {
    w = Math.max(8, Math.floor(w / 2))
    h = Math.max(8, Math.floor(h / 2))
    s.texA[i] = gpu.makeTex(w, h)
    s.texB[i] = gpu.makeTex(w, h)
    s.flowL[i] = [gpu.makeTex(w, h), gpu.makeTex(w, h)]
  }
  return s
}

// ---------------------------------------------------------------------------
// GPU synthesis — bidirectional warp with occlusion fallback
// ---------------------------------------------------------------------------

const SYNTH_FRAG = `
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform sampler2D u_flowF;   // A→B (encoded, store grid)
uniform sampler2D u_flowB;   // B→A (encoded, store grid)
uniform vec2 u_res;          // output res
uniform float u_t;           // 0..1 position between A and B
uniform float u_scale;       // flow decode scale (px @ working res)
uniform float u_workW;
uniform float u_workH;
${HS_HELPERS}
vec2 F(vec2 uv) { return decodeFlow(texture2D(u_flowF, clamp(uv, vec2(0.0), vec2(1.0))), u_scale) / vec2(u_workW, u_workH); }
vec2 Bw(vec2 uv) { return decodeFlow(texture2D(u_flowB, clamp(uv, vec2(0.0), vec2(1.0))), u_scale) / vec2(u_workW, u_workH); }
void main() {
  vec2 x = v_uv;
  // A point p of frame A sits at p + t·F(p) at time t → solve p for this pixel (fixed point).
  vec2 f = F(x);
  for (int i = 0; i < 4; i++) f = F(x - u_t * f);
  vec2 pA = x - u_t * f;
  // Same from B's side: q + (1−t)·Bw(q) = x.
  vec2 g = Bw(x);
  for (int i = 0; i < 4; i++) g = Bw(x - (1.0 - u_t) * g);
  vec2 pB = x - (1.0 - u_t) * g;
  vec3 ca = texture2D(u_texA, clamp(pA, vec2(0.001), vec2(0.999))).rgb;
  vec3 cb = texture2D(u_texB, clamp(pB, vec2(0.001), vec2(0.999))).rgb;
  // forward/backward consistency → occlusion (a pixel visible in only one frame)
  float pxLen = 1.0 / max(u_workW, u_workH);
  float occA = smoothstep(1.5, 4.0, length(f + Bw(pA + f)) / pxLen);
  float occB = smoothstep(1.5, 4.0, length(g + F(pB + g)) / pxLen);
  float wA = (1.0 - u_t) * (1.0 - occA) + 1e-3;
  float wB = u_t * (1.0 - occB) + 1e-3;
  vec3 col = (ca * wA + cb * wB) / (wA + wB);
  // both unreliable: plain crossfade (never worse than blending)
  float both = occA * occB;
  col = mix(col, mix(ca, cb, u_t), both);
  gl_FragColor = vec4(col, 1.0);
}
`

// ---------------------------------------------------------------------------
// CPU fallback (block matching) — kept for no-WebGL environments
// ---------------------------------------------------------------------------

const BLOCK = 12
const SEARCH = 7

function estimateFlowCPU(a: Float32Array, b: Float32Array, w: number, h: number) {
  const gw = Math.max(2, Math.floor(w / BLOCK))
  const gh = Math.max(2, Math.floor(h / BLOCK))
  const fx = new Float32Array(gw * gh)
  const fy = new Float32Array(gw * gh)
  const valid = new Float32Array(gw * gh)
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const cx = Math.min(w - 1, Math.round((gx + 0.5) * BLOCK))
      const cy = Math.min(h - 1, Math.round((gy + 0.5) * BLOCK))
      let bestCost = Infinity
      let bestDx = 0, bestDy = 0
      for (let dy = -SEARCH; dy <= SEARCH; dy += 2) {
        for (let dx = -SEARCH; dx <= SEARCH; dx += 2) {
          let cost = 0
          let cnt = 0
          for (let by = -4; by <= 4; by += 2) {
            for (let bx = -4; bx <= 4; bx += 2) {
              const px = Math.min(w - 1, Math.max(0, cx + bx))
              const py = Math.min(h - 1, Math.max(0, cy + by))
              const qx = Math.min(w - 1, Math.max(0, cx + bx + dx))
              const qy = Math.min(h - 1, Math.max(0, cy + by + dy))
              cost += Math.abs(a[py * w + px] - b[qy * w + qx])
              cnt++
            }
          }
          cost /= cnt
          if (cost < bestCost) { bestCost = cost; bestDx = dx; bestDy = dy }
        }
      }
      const gi = gy * gw + gx
      fx[gi] = bestDx
      fy[gi] = bestDy
      const mean = localMean(a, cx, cy, w, h)
      let varr = 0
      for (let by = -4; by <= 4; by += 2) {
        for (let bx = -4; bx <= 4; bx += 2) {
          const px = Math.min(w - 1, Math.max(0, cx + bx))
          const py = Math.min(h - 1, Math.max(0, cy + by))
          const d = a[py * w + px] - mean
          varr += d * d
        }
      }
      valid[gi] = varr > 0.002 && bestCost < 0.25 ? 1 : 0
    }
  }
  // median smoothing 3x3
  const fxS = new Float32Array(gw * gh)
  const fyS = new Float32Array(gw * gh)
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const xs: number[] = [], ys: number[] = []
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const nx = Math.min(gw - 1, Math.max(0, gx + ox))
          const ny = Math.min(gh - 1, Math.max(0, gy + oy))
          const gi = ny * gw + nx
          if (valid[gi]) { xs.push(fx[gi]); ys.push(fy[gi]) }
        }
      }
      const gi = gy * gw + gx
      if (xs.length >= 4) {
        xs.sort((p, q) => p - q); ys.sort((p, q) => p - q)
        fxS[gi] = xs[Math.floor(xs.length / 2)]
        fyS[gi] = ys[Math.floor(ys.length / 2)]
        valid[gi] = 1
      } else {
        fxS[gi] = 0; fyS[gi] = 0; valid[gi] = 0
      }
    }
  }
  return { fx: fxS, fy: fyS, valid, gw, gh }
}

function localMean(a: Float32Array, cx: number, cy: number, w: number, h: number): number {
  let s = 0, c = 0
  for (let by = -4; by <= 4; by += 2) {
    for (let bx = -4; bx <= 4; bx += 2) {
      const px = Math.min(w - 1, Math.max(0, cx + bx))
      const py = Math.min(h - 1, Math.max(0, cy + by))
      s += a[py * w + px]
      c++
    }
  }
  return s / c
}

function rgbaOf(src: ImageBitmap | HTMLCanvasElement): Uint8ClampedArray {
  const w = src.width, h = src.height
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  const ctx = c.getContext('2d')!
  ctx.drawImage(src as CanvasImageSource, 0, 0)
  return ctx.getImageData(0, 0, w, h).data
}

function toLuma(data: Uint8ClampedArray, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h)
  for (let i = 0; i < w * h; i++) {
    out[i] = (data[i * 4] * 0.2126 + data[i * 4 + 1] * 0.7152 + data[i * 4 + 2] * 0.0722) / 255
  }
  return out
}


// ---------------------------------------------------------------------------
// Shared GPU for slow-motion sessions
//
// ONE WebGL context serves every session (flow estimation + synthesis). Before, each
// session opened its own context: with 8 slow-mo shots + the viewer + nested comps the
// browser hit its context cap (16) and killed the oldest — often the viewer.
// Synthesis draws straight into this context's canvas (no readPixels / putImageData /
// new canvases per frame: that round trip cost ~80 ms per in-between frame).
// ---------------------------------------------------------------------------

/** Output passes: v_uv in IMAGE space (v=0 top) so the canvas shows the frame upright. */
const OUT_VERT = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`
const BLIT_FRAG = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
void main() { gl_FragColor = vec4(texture2D(u_tex, v_uv).rgb, 1.0); }
`

interface SharedGPU {
  gpu: GLCtx
  canvas: HTMLCanvasElement
  synth: WebGLProgram
  blit: WebGLProgram
  sL: Record<string, WebGLUniformLocation | null>
  bL: Record<string, WebGLUniformLocation | null>
  buf: WebGLBuffer
  epoch: number
  /** what the canvas currently holds (same request twice = no redraw) */
  owner: unknown
  key: string
}
let SH: SharedGPU | null = null
let shEpoch = 0
let shFailed = false

function linkOut(gl: WebGLRenderingContext, frag: string): { p: WebGLProgram; L: Record<string, WebGLUniformLocation | null> } {
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src); gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`out shader: ${gl.getShaderInfoLog(s)?.slice(0, 200)}`)
    return s
  }
  const p = gl.createProgram()!
  gl.attachShader(p, sh(gl.VERTEX_SHADER, OUT_VERT)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, frag)); gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('out link failed')
  const L: Record<string, WebGLUniformLocation | null> = {}
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number
  for (let i = 0; i < n; i++) { const u = gl.getActiveUniform(p, i); if (u) L[u.name] = gl.getUniformLocation(p, u.name) }
  return { p, L }
}

function sharedGPU(): SharedGPU | null {
  if (SH && !SH.gpu.gl.isContextLost()) return SH
  if (shFailed) return null
  try {
    const gpu = new GLCtx(true)
    const gl = gpu.gl
    const canvas = gl.canvas as HTMLCanvasElement
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); SH = null })
    gpu.program('hs', HS_FRAG); gpu.program('down', DOWN_FRAG); gpu.program('upflow', UPFLOW_FRAG); gpu.program('store', STORE_FRAG)
    const s = linkOut(gl, SYNTH_FRAG), b = linkOut(gl, BLIT_FRAG)
    const buf = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW)
    SH = { gpu, canvas, synth: s.p, blit: b.p, sL: s.L, bL: b.L, buf, epoch: ++shEpoch, owner: null, key: '' }
    return SH
  } catch {
    shFailed = true
    return null
  }
}

/** Longest side of synthesized frames. The preview asks for less than the export. */
let outMax = 1920
export function setInterpOutputMax(px: number) { outMax = Math.max(160, px || 1920) }
export function getInterpOutputMax() { return outMax }

/** Longest side of the frames a slow-mo session keeps in memory: Full resolution keeps 1080p
 *  sources whole (at 1280 the slow-mo looked soft next to the rest of the comp in Full). */
const storeMax = () => (outMax >= 4000 ? 1920 : 1280)
const MOBILE = typeof navigator !== 'undefined' && /iP(hone|ad|od)|Android/i.test(navigator.userAgent)
/** Bytes one session may keep for its frames (ImageBitmaps). */
const STORE_BUDGET = (MOBILE ? 240 : 480) * 1024 * 1024
/** Never decode more than this many frames for one session (longer windows are subsampled). */
const MAX_FRAMES = 360

// ---------------------------------------------------------------------------
// Session implementation
// ---------------------------------------------------------------------------

class SessionImpl implements InterpSession {
  clipId: string
  inPoint: number
  endPoint: number
  workingW = 0
  workingH = 0
  quality: InterpQuality
  frames: SampleFrame[] = []
  flows: FlowPair[] = []
  status: InterpSession['status'] = 'extracting'
  progress = 0
  error?: string
  engine: 'gpu' | 'cpu' = 'gpu'
  /** slow-mo sessions: frames are every real frame of the window, uniformly spaced */
  fps = 30
  t0 = 0
  assetId = ''

  private tier: QualityTier
  // Video Lab only: its own context + read-back synthesis (full-res canvases)
  gpu: GLCtx | null = null
  scratch: FlowScratch | null = null
  private synthTexA: WebGLTexture | null = null
  private synthTexB: WebGLTexture | null = null
  private synthProg: WebGLProgram | null = null
  private synthLocs: Record<string, WebGLUniformLocation | null> = {}
  private synthFbo: WebGLFramebuffer | null = null
  private synthTex: WebGLTexture | null = null
  private synthW = 0
  private synthH = 0
  private flowTexCache = new Map<number, { fwd: WebGLTexture; bwd: WebGLTexture }>()
  private flowTexOrder: number[] = []
  // slow-mo sessions: textures in the SHARED context (LRU)
  private epoch = -1
  private frameTex = new Map<number, WebGLTexture>()
  private frameTexOrder: number[] = []
  private sFlowTex = new Map<number, { fwd: WebGLTexture; bwd: WebGLTexture }>()
  private sFlowOrder: number[] = []
  private cpuCache = new Map<string, HTMLCanvasElement>()

  constructor(clipId: string, inPoint: number, endPoint: number, quality: InterpQuality, tier?: QualityTier) {
    this.clipId = clipId
    this.inPoint = inPoint
    this.endPoint = endPoint
    this.quality = quality
    this.tier = tier ?? TIERS[quality]
  }

  // ---- Video Lab (Flowframes-style clip conversion): one frame pair at a time ----
  /** Load a new A/B pair (full-res canvases): flow at working res, synthesis at full res. */
  labSetPair(aFull: HTMLCanvasElement, bFull: HTMLCanvasElement): void {
    const work = (src: HTMLCanvasElement) => {
      const k = Math.min(1, this.tier.workMaxDim / Math.max(src.width, src.height))
      const c = document.createElement('canvas')
      c.width = Math.max(8, Math.round(src.width * k)); c.height = Math.max(8, Math.round(src.height * k))
      c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height)
      return c
    }
    const wa = work(aFull), wb = work(bFull)
    const fa: SampleFrame = { time: 0, data: toLuma(rgbaOf(wa), wa.width, wa.height), rgba: wa, w: wa.width, h: wa.height }
    const fb: SampleFrame = { time: 1, data: toLuma(rgbaOf(wb), wb.width, wb.height), rgba: wb, w: wb.width, h: wb.height }
    // drop previous pair's flow textures
    if (this.gpu) for (const e of this.flowTexCache.values()) { this.gpu.gl.deleteTexture(e.fwd); this.gpu.gl.deleteTexture(e.bwd) }
    this.flowTexCache.clear(); this.flowTexOrder = []
    this.flows = []
    let gpuOk = this.engine === 'gpu'
    if (gpuOk) {
      try {
        if (!this.gpu) this.gpu = new GLCtx()
        const gpu = this.gpu
        gpu.program('hs', HS_FRAG); gpu.program('down', DOWN_FRAG); gpu.program('upflow', UPFLOW_FRAG); gpu.program('store', STORE_FRAG)
        if (!this.scratch || this.workingW !== fa.w || this.workingH !== fa.h) {
          this.workingW = fa.w; this.workingH = fa.h
          this.scratch = makeScratch(gpu, fa.w, fa.h, this.tier.levels, Math.min(200, fa.w), Math.min(200, fa.h))
        }
        const r = estimateFlowGPU(gpu, fa, fb, this.tier, this.scratch)
        this.flows.push({ fwd: r.fwd, bwd: r.bwd, gw: r.gw, gh: r.gh, maxFlow: r.maxFlow, t0: 0, t1: 1 })
      } catch {
        gpuOk = false
        this.engine = 'cpu'
      }
    }
    if (!gpuOk) {
      const f = estimateFlowCPU(fa.data, fb.data, fa.w, fa.h)
      this.flows.push({ fwd: new Uint8Array(0), bwd: new Uint8Array(0), gw: f.gw, gh: f.gh, maxFlow: FLOW_BYTE_SCALE, t0: 0, t1: 1, cpuFx: f.fx, cpuFy: f.fy, cpuValid: f.valid })
    }
    this.workingW = fa.w; this.workingH = fa.h
    // synthesis samples the FULL-res frames
    this.frames = [
      { time: 0, data: fa.data, rgba: aFull, w: aFull.width, h: aFull.height },
      { time: 1, data: fb.data, rgba: bFull, w: bFull.width, h: bFull.height },
    ]
    this.status = 'ready'
  }

  /** In-between frame at t∈(0,1) for the current pair, at full resolution. */
  labSynth(t: number): HTMLCanvasElement {
    const a = this.frames[0], b = this.frames[1]
    if (this.engine === 'gpu' && this.ensureSynth()) return this.generateGPU(0, a, b, t)
    // CPU path works at working res: scale the result back up
    const wa = { ...a, rgba: this.workCanvas(a.rgba as HTMLCanvasElement), w: this.workingW, h: this.workingH }
    const wb = { ...b, rgba: this.workCanvas(b.rgba as HTMLCanvasElement), w: this.workingW, h: this.workingH }
    const small = this.generateCPU(0, wa, wb, t)
    const out = document.createElement('canvas')
    out.width = a.w; out.height = a.h
    out.getContext('2d')!.drawImage(small, 0, 0, a.w, a.h)
    return out
  }
  private workCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
    const c = document.createElement('canvas')
    c.width = this.workingW; c.height = this.workingH
    c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height)
    return c
  }

  private ensureSynth(): boolean {
    if (this.synthProg && this.gpu) return true
    try {
      if (!this.gpu) this.gpu = new GLCtx()
      const gl = this.gpu.gl
      const compile = (type: number, src: string) => {
        const sh = gl.createShader(type)!
        gl.shaderSource(sh, src)
        gl.compileShader(sh)
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          throw new Error(`synth shader: ${gl.getShaderInfoLog(sh)?.slice(0, 200)}`)
        }
        return sh
      }
      const p = gl.createProgram()!
      gl.attachShader(p, compile(gl.VERTEX_SHADER, FLOW_VERT))
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, SYNTH_FRAG))
      gl.linkProgram(p)
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        throw new Error('synth link failed')
      }
      this.synthProg = p
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number
      for (let i = 0; i < n; i++) {
        const info = gl.getActiveUniform(p, i)
        if (!info) continue
        this.synthLocs[info.name] = gl.getUniformLocation(p, info.name)
      }
      this.synthFbo = gl.createFramebuffer()!
      this.synthTex = gl.createTexture()!
      return true
    } catch {
      this.gpu = null
      this.synthProg = null
      return false
    }
  }

  // ---- slow-motion playback: every real frame in memory, in-betweens by optical flow ----

  /** True when this session can serve `sourceTime` (no decoder / seek needed). */
  covers(sourceTime: number): boolean {
    if (this.status !== 'ready' || this.frames.length < 2) return false
    const u = (sourceTime - this.t0) * this.fps
    return u >= -0.5 && u <= this.frames.length - 0.5
  }

  getFrame(sourceTime: number): HTMLCanvasElement | ImageBitmap | null {
    if (!this.covers(sourceTime)) return null
    const n = this.frames.length
    const u = Math.min(n - 1, Math.max(0, (sourceTime - this.t0) * this.fps))
    let i = Math.floor(u)
    let f = u - i
    if (i >= n - 1) { i = n - 2; f = 1 }
    // a hair from a real frame IS that frame (no synthesis, no softening)
    if (f < 0.004) f = 0
    else if (f > 0.996) f = 1
    if (this.engine === 'gpu') {
      const out = this.gpuFrame(i, f)
      if (out) return out
      this.engine = 'cpu'
    }
    return this.cpuFrame(i, f)
  }

  private outSize(): [number, number] {
    const fr = this.frames[0]
    const k = Math.min(1, outMax / Math.max(fr.w, fr.h))
    return [Math.max(2, Math.round(fr.w * k)), Math.max(2, Math.round(fr.h * k))]
  }

  private lruTex<T>(map: Map<number, T>, order: number[], i: number, cap: number, make: () => T, free: (v: T) => void): T {
    const hit = map.get(i)
    if (hit) { const j = order.indexOf(i); if (j >= 0) { order.splice(j, 1); order.push(i) } return hit }
    while (order.length >= cap) { const old = order.shift()!; const v = map.get(old); if (v) free(v); map.delete(old) }
    const v = make()
    map.set(i, v); order.push(i)
    return v
  }

  private gpuFrame(i: number, f: number): HTMLCanvasElement | null {
    const S = sharedGPU()
    if (!S) return null
    const gl = S.gpu.gl
    if (this.epoch !== S.epoch) {
      // new context (first use or after a context loss): old textures are gone
      this.frameTex.clear(); this.frameTexOrder = []
      this.sFlowTex.clear(); this.sFlowOrder = []
      this.epoch = S.epoch
    }
    const [ow, oh] = this.outSize()
    const key = `${i}:${f.toFixed(4)}:${ow}x${oh}`
    if (S.owner === this && S.key === key) return S.canvas
    const frameTexture = (k: number) => this.lruTex(this.frameTex, this.frameTexOrder, k, 6, () => {
      const t = S.gpu.makeTex()
      S.gpu.upload(t, this.frames[k].rgba as TexImageSource, this.frames[k].w, this.frames[k].h, gl.LINEAR)
      return t
    }, t => gl.deleteTexture(t))
    try {
      if (S.canvas.width !== ow || S.canvas.height !== oh) { S.canvas.width = ow; S.canvas.height = oh }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, ow, oh)
      const exact = f === 0 || f === 1 || !this.flows[i] || this.flows[i].fwd.length === 0
      const prog = exact ? S.blit : S.synth
      gl.useProgram(prog)
      gl.bindBuffer(gl.ARRAY_BUFFER, S.buf)
      const aPos = gl.getAttribLocation(prog, 'a_pos')
      gl.enableVertexAttribArray(aPos)
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
      if (exact) {
        const k = f >= 0.5 ? i + 1 : i
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, frameTexture(k))
        gl.uniform1i(S.bL['u_tex']!, 0)
      } else {
        const ta = frameTexture(i), tb = frameTexture(i + 1)
        const fl = this.lruTex(this.sFlowTex, this.sFlowOrder, i, 8, () => {
          const p = this.flows[i]
          const fwd = S.gpu.makeTex(), bwd = S.gpu.makeTex()
          S.gpu.upload(fwd, p.fwd, p.gw, p.gh, gl.LINEAR)
          S.gpu.upload(bwd, p.bwd, p.gw, p.gh, gl.LINEAR)
          return { fwd, bwd }
        }, v => { gl.deleteTexture(v.fwd); gl.deleteTexture(v.bwd) })
        gl.useProgram(prog)
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, ta)
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tb)
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, fl.fwd)
        gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, fl.bwd)
        const L = S.sL
        gl.uniform1i(L['u_texA']!, 0)
        gl.uniform1i(L['u_texB']!, 1)
        gl.uniform1i(L['u_flowF']!, 2)
        gl.uniform1i(L['u_flowB']!, 3)
        gl.uniform2f(L['u_res']!, ow, oh)
        gl.uniform1f(L['u_t']!, f)
        gl.uniform1f(L['u_scale']!, FLOW_BYTE_SCALE)
        // stored flow vectors are in WORKING-res pixels (the grid only resamples the field)
        gl.uniform1f(L['u_workW']!, this.workingW)
        gl.uniform1f(L['u_workH']!, this.workingH)
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      gl.activeTexture(gl.TEXTURE0)
      S.owner = this
      S.key = key
      return S.canvas
    } catch {
      return null
    }
  }

  /** No WebGL: block-matching flow + CPU warp at working res (small LRU of outputs). */
  private cpuFrame(i: number, f: number): HTMLCanvasElement | ImageBitmap {
    const a = this.frames[i], b = this.frames[i + 1]
    if (f === 0) return a.rgba
    if (f === 1) return b.rgba
    const key = `${i}:${f.toFixed(3)}`
    const hit = this.cpuCache.get(key)
    if (hit) return hit
    const W = this.workingW, H = this.workingH
    const small = (src: SampleFrame): SampleFrame => {
      const c = document.createElement('canvas'); c.width = W; c.height = H
      c.getContext('2d')!.drawImage(src.rgba as CanvasImageSource, 0, 0, W, H)
      return { ...src, rgba: c, w: W, h: H }
    }
    const out = this.generateCPU(i, small(a), small(b), f)
    if (this.cpuCache.size > 12) this.cpuCache.delete(this.cpuCache.keys().next().value as string)
    this.cpuCache.set(key, out)
    return out
  }

  private outCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    return { canvas, ctx: canvas.getContext('2d')! }
  }

  /** Video Lab path: warp at output res with bilinear-smoothed flow + occlusion blend (read back). */
  private generateGPU(i: number, a: SampleFrame, b: SampleFrame, t: number): HTMLCanvasElement {
    const gpu = this.gpu!
    const gl = gpu.gl
    const outW = Math.min(this.tier.outMaxDim, Math.max(a.w, b.w))
    const outH = Math.round(outW * (a.h / a.w))
    const flow = this.flows[i]
    const { fwdTex, bwdTex } = this.ensureFlowTex(i, flow)

    const texA = this.synthTexA ?? gpu.makeTex()
    const texB = this.synthTexB ?? gpu.makeTex()
    this.synthTexA = texA
    this.synthTexB = texB
    const ac = document.createElement('canvas')
    ac.width = outW; ac.height = outH
    ac.getContext('2d')!.drawImage(a.rgba as CanvasImageSource, 0, 0, outW, outH)
    const bc = document.createElement('canvas')
    bc.width = outW; bc.height = outH
    bc.getContext('2d')!.drawImage(b.rgba as CanvasImageSource, 0, 0, outW, outH)
    gpu.upload(texA, ac, outW, outH, gl.LINEAR)
    gpu.upload(texB, bc, outW, outH, gl.LINEAR)

    if (this.synthW !== outW || this.synthH !== outH) {
      gl.bindTexture(gl.TEXTURE_2D, this.synthTex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, outW, outH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      this.synthW = outW
      this.synthH = outH
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.synthFbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.synthTex, 0)
    gl.viewport(0, 0, outW, outH)
    gl.useProgram(this.synthProg!)
    const buf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW)
    const aPos = gl.getAttribLocation(this.synthProg!, 'a_pos')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texA)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, texB)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, fwdTex)
    gl.activeTexture(gl.TEXTURE3)
    gl.bindTexture(gl.TEXTURE_2D, bwdTex)
    const L = this.synthLocs
    gl.uniform1i(L['u_texA']!, 0)
    gl.uniform1i(L['u_texB']!, 1)
    gl.uniform1i(L['u_flowF']!, 2)
    gl.uniform1i(L['u_flowB']!, 3)
    gl.uniform2f(L['u_res']!, outW, outH)
    gl.uniform1f(L['u_t']!, t)
    gl.uniform1f(L['u_scale']!, FLOW_BYTE_SCALE)
    gl.uniform1f(L['u_workW']!, this.workingW)
    gl.uniform1f(L['u_workH']!, this.workingH)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.deleteBuffer(buf)

    const pixels = new Uint8Array(outW * outH * 4)
    gl.readPixels(0, 0, outW, outH, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    const { canvas, ctx } = this.outCanvas(outW, outH)
    const img = ctx.createImageData(outW, outH)
    // FBO rows are already in image (top-down) order (no UNPACK_FLIP_Y on upload)
    img.data.set(pixels)
    ctx.putImageData(img, 0, 0)
    return canvas
  }

  private ensureFlowTex(i: number, flow: FlowPair | undefined): { fwdTex: WebGLTexture; bwdTex: WebGLTexture } {
    const gpu = this.gpu!
    const gl = gpu.gl
    const hit = this.flowTexCache.get(i)
    if (hit) return { fwdTex: hit.fwd, bwdTex: hit.bwd }
    if (this.flowTexOrder.length >= 12) {
      const old = this.flowTexOrder.shift()!
      const e = this.flowTexCache.get(old)
      if (e) {
        gl.deleteTexture(e.fwd)
        gl.deleteTexture(e.bwd)
        this.flowTexCache.delete(old)
      }
    }
    const fwdTex = gpu.makeTex()
    const bwdTex = gpu.makeTex()
    const gw = flow?.gw ?? 8
    const gh = flow?.gh ?? 8
    gpu.upload(fwdTex, flow?.fwd ?? zeroFlow(gw, gh), gw, gh, gl.LINEAR)
    gpu.upload(bwdTex, flow?.bwd ?? zeroFlow(gw, gh), gw, gh, gl.LINEAR)
    this.flowTexCache.set(i, { fwd: fwdTex, bwd: bwdTex })
    this.flowTexOrder.push(i)
    return { fwdTex, bwdTex }
  }

  /** CPU fallback path (block-matching warp + blend). */
  private generateCPU(i: number, a: SampleFrame, b: SampleFrame, t: number): HTMLCanvasElement {
    const w = a.w, h = a.h
    const flow = this.flows[i]
    const aC = rgbaOf(a.rgba)
    const bC = rgbaOf(b.rgba)
    const { canvas, ctx } = this.outCanvas(w, h)
    const out = ctx.createImageData(w, h)
    const od = out.data
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const di = (y * w + x) * 4
        let dx = 0, dy = 0, valid = 0
        if (flow?.cpuFx && flow?.cpuFy) {
          const gw = flow.gw, gh = flow.gh
          const gx = (x / w) * gw
          const gy = (y / h) * gh
          const x0 = Math.min(gw - 2, Math.max(0, Math.floor(gx)))
          const y0 = Math.min(gh - 2, Math.max(0, Math.floor(gy)))
          const tx = gx - x0, ty = gy - y0
          const i00 = y0 * gw + x0
          const i10 = i00 + 1
          const i01 = i00 + gw
          const i11 = i00 + gw + 1
          const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty
          dx = (flow.cpuFx[i00] * w00 + flow.cpuFx[i10] * w10 + flow.cpuFx[i01] * w01 + flow.cpuFx[i11] * w11) * t
          dy = (flow.cpuFy[i00] * w00 + flow.cpuFy[i10] * w10 + flow.cpuFy[i01] * w01 + flow.cpuFy[i11] * w11) * t
          valid = (flow.cpuValid?.[i00] ?? 0) > 0 ? 1 : 0
        }
        const ax = Math.min(w - 1, Math.max(0, Math.round(x + dx)))
        const ay = Math.min(h - 1, Math.max(0, Math.round(y + dy)))
        const bx = Math.min(w - 1, Math.max(0, Math.round(x - dx)))
        const by = Math.min(h - 1, Math.max(0, Math.round(y - dy)))
        const ai = (ay * w + ax) * 4
        const bi = (by * w + bx) * 4
        const wa = valid > 0 ? t : 1 - t
        for (let c = 0; c < 4; c++) {
          od[di + c] = Math.round(aC[ai + c] * (1 - wa) + bC[bi + c] * wa)
        }
      }
    }
    ctx.putImageData(out, 0, 0)
    return canvas
  }

  dispose() {
    for (const f of this.frames) {
      if ('close' in f.rgba && typeof f.rgba.close === 'function') f.rgba.close()
    }
    this.frames = []
    this.flows = []
    this.cpuCache.clear()
    // shared-context textures
    const S = SH
    if (S && this.epoch === S.epoch && !S.gpu.gl.isContextLost()) {
      const gl = S.gpu.gl
      for (const t of this.frameTex.values()) gl.deleteTexture(t)
      for (const e of this.sFlowTex.values()) { gl.deleteTexture(e.fwd); gl.deleteTexture(e.bwd) }
      if (S.owner === this) { S.owner = null; S.key = '' }
    }
    this.frameTex.clear(); this.sFlowTex.clear(); this.frameTexOrder = []; this.sFlowOrder = []
    // Video Lab: own context
    if (this.gpu) {
      const gl = this.gpu.gl
      for (const t of [this.synthTexA, this.synthTexB, this.synthTex]) {
        if (t) gl.deleteTexture(t)
      }
      freeScratch(gl, this.scratch)
      this.scratch = null
      for (const e of this.flowTexCache.values()) {
        gl.deleteTexture(e.fwd)
        gl.deleteTexture(e.bwd)
      }
      if (this.synthProg) gl.deleteProgram(this.synthProg)
      if (this.synthFbo) gl.deleteFramebuffer(this.synthFbo)
      this.gpu.dispose()
      this.gpu = null
    }
    this.flowTexCache.clear()
    this.synthProg = null
    this.status = 'error'
    this.error = 'disposed'
  }
}

/**
 * Flowframes-style pair interpolator for the Video Lab: feed consecutive
 * source frames, get motion-compensated in-betweens at full resolution.
 */
export class PairInterpolator {
  private s: SessionImpl
  constructor(quality: InterpQuality = 'quality', outMaxDim = 4096) {
    this.s = new SessionImpl('videolab', 0, 1, quality, { ...TIERS[quality], outMaxDim, maxOutCache: 2 })
  }
  get engine() { return this.s.engine }
  setPair(a: HTMLCanvasElement, b: HTMLCanvasElement) { this.s.labSetPair(a, b) }
  synth(t: number): HTMLCanvasElement { return this.s.labSynth(t) }
  dispose() { this.s.frames = []; this.s.dispose() }
}

// ---------------------------------------------------------------------------
// Registry + build API
// ---------------------------------------------------------------------------

const sessions = new Map<string, SessionImpl>()

export function getInterpSession(clipId: string): InterpSession | null {
  return sessions.get(clipId) ?? null
}

function emit(name: string, detail?: unknown) {
  try { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(name, { detail })) } catch { /* ssr */ }
}

/**
 * Drop a clip's session. `forget` = the user turned smooth slow-mo OFF for the clip:
 * its saved marker is removed too (otherwise the project rebuilds the session on open).
 */
export function disposeInterpSession(clipId: string, forget = false) {
  const s = sessions.get(clipId)
  if (s) {
    s.dispose()
    sessions.delete(clipId)
  }
  if (forget) emit('as-interp-removed', { clipId })
  if (sessions.size === 0) clearSynthesisHook()
}

export function disposeAllInterpSessions() {
  queue.length = 0
  queued.clear()
  for (const id of [...sessions.keys()]) disposeInterpSession(id)
}

export function listSessions(): { clipId: string; status: string; frames: number; engine: string; quality: string; fps: number; from: number; to: number; w: number; h: number }[] {
  return [...sessions.values()].map(s => ({
    clipId: s.clipId, status: s.status, frames: s.frames.length, engine: s.engine, quality: s.quality,
    fps: s.fps, from: +s.t0.toFixed(4), to: +s.endPoint.toFixed(4), w: s.frames[0]?.w ?? 0, h: s.frames[0]?.h ?? 0,
  }))
}

// ---- render-pipeline wiring: mediaManager consults ready sessions ----------

let hookInstalled = false

function installSynthesisHook() {
  if (hookInstalled) return
  hookInstalled = true
  mediaManager.synthesisHook = (clip, sourceTime) => {
    const s = sessions.get(clip.id)
    if (!s || s.status !== 'ready') return null
    return s.getFrame(sourceTime)
  }
  // a covered clip is served from memory: the playback / export engines skip its decoder (no seeks)
  mediaManager.synthesisCovers = (clip, sourceTime) => {
    const s = sessions.get(clip.id)
    return !!s && s.covers(sourceTime)
  }
}

function clearSynthesisHook() {
  if (!hookInstalled) return
  if (sessions.size === 0) {
    mediaManager.synthesisHook = null
    mediaManager.synthesisCovers = null
    hookInstalled = false
  }
}

function openVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((res, rej) => {
    const el = document.createElement('video')
    el.muted = true; el.playsInline = true; el.preload = 'auto'; el.crossOrigin = 'anonymous'
    const t = setTimeout(() => rej(new Error('video load timeout')), 20000)
    el.onloadeddata = () => { clearTimeout(t); res(el) }
    el.onerror = () => { clearTimeout(t); rej(new Error('video load error')) }
    el.src = url
    el.load()
  })
}

/**
 * Build the slow-motion session of a clip's used source range:
 *  1. decodes EVERY real frame of the window ONCE (exact seeks to frame centres) into
 *     ImageBitmaps — the window is short (≤ ~1 s), playback never seeks again;
 *  2. estimates dense GPU optical flow (forward + backward) between consecutive frames;
 *  3. serves in-between frames for any source time straight from memory.
 * `sampleFps` = the clip's real frame rate (frame times are k / fps, so the in-betweens
 * land exactly between real frames — sampling at other times made the motion uneven).
 */
export async function buildInterpSession(
  clip: VideoClip,
  sourceDuration: number,
  sampleFps: number,
  onProgress?: (p: InterpProgress) => void,
  quality: InterpQuality = 'balanced',
  opts: { persist?: boolean } = {},
): Promise<InterpSession> {
  disposeInterpSession(clip.id)
  const asset = mediaManager.assets.get(clip.assetId)
  const fpsSrc = Math.max(1, sampleFps || asset?.fps || 30)
  const srcDur = asset?.duration && asset.duration > 0 ? asset.duration : Infinity
  const k0 = Math.max(0, Math.floor(clip.inPoint * fpsSrc + 1e-6))
  const kLast = Math.max(k0 + 1, Math.min(Math.floor(srcDur * fpsSrc - 0.5), Math.ceil((clip.inPoint + Math.max(0.05, sourceDuration)) * fpsSrc - 1e-6)))
  const total = kLast - k0 + 1
  const step = Math.max(1, Math.ceil(total / MAX_FRAMES))
  const idx: number[] = []
  for (let k = k0; k <= kLast; k += step) idx.push(k)

  const tier0 = TIERS[quality]
  // consecutive real frames move little: one pyramid level and fewer iterations are enough
  const tier: QualityTier = step === 1 ? { ...tier0, levels: Math.max(3, tier0.levels - 1), iterations: Math.max(5, Math.round(tier0.iterations * 0.7)) } : tier0
  const session = new SessionImpl(clip.id, k0 / fpsSrc, idx[idx.length - 1] / fpsSrc, quality, tier)
  session.fps = fpsSrc / step
  session.t0 = k0 / fpsSrc
  session.assetId = clip.assetId
  sessions.set(clip.id, session)
  installSynthesisHook()
  const alive = () => sessions.get(clip.id) === session
  const fail = (msg: string): never => {
    session.status = 'error'; session.error = msg
    throw new Error(msg)
  }

  // ---- 1. decode every frame of the window once ----
  onProgress?.({ phase: 'extract', progress: 0, message: 'Decoding source frames…' })
  if (!asset) fail('The clip\'s footage is not loaded')
  const url = mediaManager.urlOf(clip.assetId)
  if (!url) fail('The clip\'s footage is not loaded')
  let el: HTMLVideoElement
  try { el = await openVideo(url!) } catch (e) { return fail(e instanceof Error ? e.message : String(e)) }
  const vw = el.videoWidth || asset!.width || 1280, vh = el.videoHeight || asset!.height || 720
  let k = Math.min(1, storeMax() / Math.max(vw, vh))
  const pxMax = STORE_BUDGET / (idx.length * 4)
  if (vw * vh * k * k > pxMax) k = Math.sqrt(pxMax / (vw * vh))
  const sw = Math.max(16, Math.round(vw * k / 2) * 2), sh = Math.max(16, Math.round(vh * k / 2) * 2)
  const kw = Math.min(1, tier.workMaxDim / Math.max(sw, sh))
  session.workingW = Math.max(8, Math.round(sw * kw))
  session.workingH = Math.max(8, Math.round(sh * kw))
  const grab = document.createElement('canvas'); grab.width = sw; grab.height = sh
  const gctx = grab.getContext('2d')!
  const frames: SampleFrame[] = []
  try {
    for (let j = 0; j < idx.length; j++) {
      if (!alive()) throw new Error('cancelled')
      // frame k is shown for [k/fps, (k+1)/fps): seek to its centre
      await mediaManager.seek(el!, (idx[j] + 0.5) / fpsSrc, { exact: true, capMs: 4000 })
      gctx.drawImage(el!, 0, 0, sw, sh)
      let bmp: ImageBitmap | HTMLCanvasElement
      try { bmp = await createImageBitmap(grab) } catch { const c = document.createElement('canvas'); c.width = sw; c.height = sh; c.getContext('2d')!.drawImage(grab, 0, 0); bmp = c }
      frames.push({ time: idx[j] / fpsSrc, data: new Float32Array(0), rgba: bmp, w: sw, h: sh })
      if (j % 6 === 0) {
        session.progress = (j + 1) / idx.length * 0.45
        onProgress?.({ phase: 'extract', progress: session.progress, message: `Decoded ${j + 1}/${idx.length} frames` })
      }
    }
  } catch (e) {
    for (const f of frames) if ('close' in f.rgba) (f.rgba as ImageBitmap).close()
    el!.removeAttribute('src'); el!.load()
    if (!alive()) throw new Error('cancelled')
    return fail(e instanceof Error ? e.message : String(e))
  }
  el!.removeAttribute('src'); el!.load()
  session.frames = frames
  if (frames.length < 2) fail('Could not extract enough frames from this clip')

  // ---- 2. optical flow between consecutive real frames (shared GPU, CPU fallback) ----
  session.status = 'analyzing'
  onProgress?.({ phase: 'flow', progress: 0.45, message: 'Estimating optical flow…' })
  const S = sharedGPU()
  let scratch: FlowScratch | null = null
  if (S) {
    try { scratch = makeScratch(S.gpu, session.workingW, session.workingH, tier.levels, Math.min(200, session.workingW), Math.min(200, session.workingH)) } catch { scratch = null }
  }
  session.engine = S && scratch ? 'gpu' : 'cpu'
  const work = (f: SampleFrame): SampleFrame => ({ ...f, w: session.workingW, h: session.workingH })
  const cpuLuma = (f: SampleFrame) => {
    const c = document.createElement('canvas'); c.width = session.workingW; c.height = session.workingH
    c.getContext('2d')!.drawImage(f.rgba as CanvasImageSource, 0, 0, c.width, c.height)
    return toLuma(rgbaOf(c), c.width, c.height)
  }
  try {
    let prevLuma: Float32Array | null = null
    for (let i = 0; i < frames.length - 1; i++) {
      if (!alive()) throw new Error('cancelled')
      const a = frames[i], b = frames[i + 1]
      let done = false
      if (session.engine === 'gpu' && S && scratch) {
        try {
          const r = estimateFlowGPU(S.gpu, work(a), work(b), tier, scratch)
          session.flows.push({ fwd: r.fwd, bwd: r.bwd, gw: r.gw, gh: r.gh, maxFlow: r.maxFlow, t0: a.time, t1: b.time })
          done = true
        } catch {
          session.engine = 'cpu'
        }
      }
      if (!done) {
        const la = prevLuma ?? cpuLuma(a), lb = cpuLuma(b)
        prevLuma = lb
        const f = estimateFlowCPU(la, lb, session.workingW, session.workingH)
        session.flows.push({ fwd: new Uint8Array(0), bwd: new Uint8Array(0), gw: f.gw, gh: f.gh, maxFlow: FLOW_BYTE_SCALE, t0: a.time, t1: b.time, cpuFx: f.fx, cpuFy: f.fy, cpuValid: f.valid })
      }
      if (i % 4 === 0) {
        session.progress = 0.45 + ((i + 1) / (frames.length - 1)) * 0.55
        onProgress?.({ phase: 'flow', progress: session.progress, message: `Flow ${i + 1}/${frames.length - 1} (${session.engine === 'gpu' ? 'GPU' : 'CPU'})` })
        await new Promise(r => setTimeout(r, 0))
      }
    }
  } catch (e) {
    if (S) freeScratch(S.gpu.gl, scratch)
    if (!alive()) throw new Error('cancelled')
    return fail(e instanceof Error ? e.message : String(e))
  } finally {
    if (S && scratch) { freeScratch(S.gpu.gl, scratch); scratch = null }
  }

  session.status = 'ready'
  session.progress = 1
  onProgress?.({ phase: 'ready', progress: 1, message: `Smooth slow-mo ready · ${frames.length} real frames (${session.engine === 'gpu' ? 'GPU' : 'CPU'})` })
  emit('as-interp-ready', { clipId: clip.id })
  if (opts.persist !== false) emit('as-interp-built', { clipId: clip.id, from: session.t0, to: session.endPoint + 1 / fpsSrc, fps: fpsSrc, quality })
  return session
}

// ---- sessions saved in the project: rebuilt on open / reload --------------------

const queue: { clip: VideoClip; m: SmoothInterpMarker }[] = []
const queued = new Set<string>()
let pumping = false

/** Every clip of the project (all comps) that asks for smooth slow-mo. */
function markedClips(doc: ProjectDoc): { clip: VideoClip; m: SmoothInterpMarker }[] {
  const out: { clip: VideoClip; m: SmoothInterpMarker }[] = []
  const seen = new Set<string>()
  const scan = (clips: ProjectDoc['clips']) => {
    for (const c of clips) {
      if (c.kind !== 'video' || seen.has(c.id)) continue
      const m = (c as VideoClip).smoothInterp
      if (m && m.to > m.from) { seen.add(c.id); out.push({ clip: c as VideoClip, m }) }
    }
  }
  scan(doc.clips)
  for (const p of doc.precomps ?? []) scan(p.clips)
  return out
}

export function hasSmoothInterp(doc: ProjectDoc): boolean {
  if (doc.clips.some(c => c.kind === 'video' && (c as VideoClip).smoothInterp)) return true
  return !!doc.precomps?.some(p => p.clips.some(c => c.kind === 'video' && (c as VideoClip).smoothInterp))
}

/** Is the clip's session there and built for this marker? */
function sessionMatches(s: SessionImpl | undefined, m: SmoothInterpMarker, assetId: string): boolean {
  if (!s || s.status === 'error' || s.assetId !== assetId) return false
  const tol = 1.5 / Math.max(1, m.fps)
  return Math.abs(s.t0 - m.from) <= tol && Math.abs(s.endPoint + 1 / Math.max(1, m.fps) - m.to) <= tol * 2
}

/**
 * Make sure every clip marked for smooth slow-mo has its session (built one at a time in
 * the background). Called on every project change: cheap when nothing is missing.
 */
export function ensureInterpSessions(doc: ProjectDoc) {
  for (const w of markedClips(doc)) {
    if (queued.has(w.clip.id)) continue
    if (sessionMatches(sessions.get(w.clip.id), w.m, w.clip.assetId)) continue
    queued.add(w.clip.id)
    queue.push(w)
  }
  void pump()
}

export function interpQueueState() {
  return { queued: queue.length, building: pumping, ready: [...sessions.values()].filter(s => s.status === 'ready').length }
}

async function pump() {
  if (pumping) return
  pumping = true
  try {
    while (queue.length) {
      const job = queue.shift()!
      // footage registers asynchronously after a reload (blob URLs restored from storage)
      let tries = 0
      while (!mediaManager.urlOf(job.clip.assetId) && tries++ < 120) await new Promise(r => setTimeout(r, 500))
      queued.delete(job.clip.id)
      if (!mediaManager.urlOf(job.clip.assetId)) continue
      try {
        emit('as-interp-progress', { clipId: job.clip.id, progress: 0, left: queue.length + 1 })
        await buildInterpSession({ ...job.clip, inPoint: job.m.from }, job.m.to - job.m.from, job.m.fps, p => {
          emit('as-interp-progress', { clipId: job.clip.id, progress: p.progress, left: queue.length + 1, message: p.message })
        }, job.m.quality ?? 'balanced', { persist: false })
      } catch (e) {
        if ((e as Error).message !== 'cancelled') console.warn('smooth slow-mo', e)
      }
    }
  } finally {
    pumping = false
    emit('as-interp-progress', { left: 0, progress: 1 })
  }
}
