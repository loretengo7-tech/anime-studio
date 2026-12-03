/**
 * ANIME STUDIO — full-rate measurement of a reference edit (every frame, no guessing).
 *
 * Pure functions over per-frame features (small luma + a few stats), so the same code
 * runs in the app (frames from WebCodecs) and in offline tests (frames from ffmpeg).
 *
 * What it measures, frame-accurate:
 *  - cuts (the exact first frame of every shot) and white flashes;
 *  - the camera of every shot as a similarity per frame: pan, zoom AND rotation;
 *  - transitions around each cut: slide / bounce offsets (screen space, like an
 *    adjustment layer with Offset), exposure flash curve, blur curve (directional or not);
 *  - blur pulses (lens-blur "breaths" on a cut or mid-shot);
 *  - text overlays that stay on screen across cuts (time range, box, glow);
 *  - speed ramps: how fast the CONTENT moves through the shot (camera removed).
 *
 * Learned from real projects of editors (AE): a typical anime edit stacks one null per
 * shot (3D zoom out / in with a strong ease into the end, ±3-5° rotation drift), a
 * Twixtor ramp (100 % → 50 %), motion blur on every shot, transition adjustment layers
 * (shift with a damped bounce + directional blur + exposure flash) and a global grade.
 */

export interface FrameFeat {
  /** Luma at the analysis size (0..255). */
  lum: Uint8Array
  /** Mean luma 0..1 and channel means 0..1. */
  mean: number; r: number; g: number; b: number
  /** Mean squared gradient along x / y (sharpness; luma 0..1 units, feature resolution). */
  gx: number; gy: number
  /** Horizontal shift (px at w×h) between the red and blue pictures — an RGB split — and how much
   *  better that shift matches them than none (0..1; ~0 on a normal frame). */
  split?: number; splitGain?: number
  /** Every 8th pixel's RGB (w/8 × h/8, interleaved): exposure is simulated per channel on it. */
  rgb?: Uint8Array
}

/** Features of one RGBA frame of size w×h: stats at w×h, luma stored at (w/2)×(h/2). */
export function frameFeatures(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): FrameFeat {
  const L = new Float32Array(w * h)
  let sr = 0, sg = 0, sb = 0, sl = 0
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2]
    sr += r; sg += g; sb += b
    const l = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255
    L[i] = l; sl += l
  }
  let gx = 0, gy = 0, n = 0
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x
    const dx = (L[i + 1] - L[i - 1]) * 0.5, dy = (L[i + w] - L[i - w]) * 0.5
    gx += dx * dx; gy += dy * dy; n++
  }
  const W = w >> 1, H = h >> 1
  const lum = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * 2) * w + x * 2
    lum[y * W + x] = Math.round((L[i] + L[i + 1] + L[i + w] + L[i + w + 1]) * 63.75)
  }
  // small RGB picture: single pixels, every 8th (block means would average lines and whites
  // together before the exposure clips them, and read a flash as fewer stops)
  const TW = Math.max(1, w >> 3), TH = Math.max(1, h >> 3)
  const rgb = new Uint8Array(TW * TH * 3)
  for (let ty = 0; ty < TH; ty++) for (let tx = 0; tx < TW; tx++) {
    const p = (Math.min(h - 1, ty * 8 + 4) * w + Math.min(w - 1, tx * 8 + 4)) * 4, q = (ty * TW + tx) * 3
    rgb[q] = rgba[p]; rgb[q + 1] = rgba[p + 1]; rgb[q + 2] = rgba[p + 2]
  }
  // RGB split: the red and blue edges slide apart along x
  const S = 10
  let split = 0, splitGain = 0
  if (w > 4 * S && h > 4) {
    const gR = new Float32Array(w * h), gB = new Float32Array(w * h)
    for (let y = 0; y < h; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, p = i * 4
      gR[i] = rgba[p + 4] - rgba[p - 4]; gB[i] = rgba[p + 6] - rgba[p - 2]
    }
    let c0 = 0, best = Infinity, bs = 0
    for (let s = -S; s <= S; s++) {
      let c = 0
      for (let y = 1; y < h - 1; y += 2) for (let x = S + 1; x < w - S - 1; x++) { const i = y * w + x; c += Math.abs(gR[i] - gB[i + s]) }
      if (s === 0) c0 = c
      if (c < best - 1e-9 || (Math.abs(c - best) <= 1e-9 && Math.abs(s) < Math.abs(bs))) { best = c; bs = s }
    }
    split = bs; splitGain = c0 > 0 ? Math.max(0, 1 - best / c0) : 0
  }
  const N = w * h
  return { lum, mean: sl / N, r: sr / N / 255, g: sg / N / 255, b: sb / N / 255, gx: gx / Math.max(1, n), gy: gy / Math.max(1, n), split, splitGain, rgb }
}

// ------------------------------------------------------------------ registration

/** Similarity between consecutive frames (content displacement in analysis px, y-down). */
export interface PairMotion { dx: number; dy: number; ds: number; dr: number; err: number }

function normalized(l: Uint8Array): Float32Array {
  let s = 0; for (let i = 0; i < l.length; i++) s += l[i]
  // (near-black frames: no blow-up of the noise)
  const k = l.length / Math.max(l.length * 8, s)
  const out = new Float32Array(l.length)
  for (let i = 0; i < l.length; i++) out[i] = l[i] * k * 0.5
  return out
}

function down2(a: Float32Array, W: number, H: number): { a: Float32Array; W: number; H: number } {
  const w = W >> 1, h = H >> 1, o = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * 2 * W + x * 2
    o[y * w + x] = (a[i] + a[i + 1] + a[i + W] + a[i + W + 1]) * 0.25
  }
  return { a: o, W: w, H: h }
}

/** Mean abs difference of cur vs prev shifted by (sx, sy) (integer), cropped to the overlap. */
function costT(prev: Float32Array, cur: Float32Array, W: number, H: number, sx: number, sy: number): number {
  const m = 1
  let acc = 0, n = 0
  const x0 = Math.max(m, m + sx), x1 = Math.min(W - m, W - m + sx)
  const y0 = Math.max(m, m + sy), y1 = Math.min(H - m, H - m + sy)
  for (let y = y0; y < y1; y++) {
    const ro = y * W, rp = (y - sy) * W - sx
    for (let x = x0; x < x1; x++) { acc += Math.abs(cur[ro + x] - prev[rp + x]); n++ }
  }
  return n > (W * H) / 5 ? acc / n : 1e9
}


function solveN(A: number[][], b: number[]): number[] | null {
  const n = b.length
  const M = A.map((r, i) => [...r, b[i]])
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r
    if (Math.abs(M[p][c]) < 1e-14) return null
    ;[M[c], M[p]] = [M[p], M[c]]
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k] }
  }
  return M.map((r, i) => r[n] / r[i])
}

/**
 * Similarity (translation + zoom + rotation) of `cur` relative to `prev`:
 * coarse-to-fine translation search (catches fast slides, up to ~1/4 of the frame per
 * frame) then Gauss-Newton on 4 parameters at full analysis resolution.
 */
export function registerPair(prevL: Uint8Array, curL: Uint8Array, W: number, H: number): PairMotion {
  const p0 = normalized(prevL), c0 = normalized(curL)
  const p1 = down2(p0, W, H), c1 = down2(c0, W, H)
  const p2 = down2(p1.a, p1.W, p1.H), c2 = down2(c1.a, c1.W, c1.H)
  // level 2: wide search
  const R2x = Math.max(2, Math.round(p2.W / 4)), R2y = Math.max(2, Math.round(p2.H / 4))
  let bx = 0, by = 0, best = costT(p2.a, c2.a, p2.W, p2.H, 0, 0)
  for (let sy = -R2y; sy <= R2y; sy++) for (let sx = -R2x; sx <= R2x; sx++) {
    const c = costT(p2.a, c2.a, p2.W, p2.H, sx, sy)
    if (c < best - 1e-6) { best = c; bx = sx; by = sy }
  }
  // level 1 and 0: refine ±1 around the doubled estimate
  let lx = bx * 2, ly = by * 2
  for (const lv of [{ p: p1.a, c: c1.a, W: p1.W, H: p1.H }, { p: p0, c: c0, W, H }]) {
    let b = Infinity, ax = lx, ay = ly
    for (let sy = -1; sy <= 1; sy++) for (let sx = -1; sx <= 1; sx++) {
      const c = costT(lv.p, lv.c, lv.W, lv.H, lx + sx, ly + sy)
      if (c < b) { b = c; ax = lx + sx; ay = ly + sy }
    }
    lx = ax; ly = ay
    if (lv.W !== W) { lx *= 2; ly *= 2 }
  }
  // Gauss-Newton, 4 params: X = c + A (x - c) - t, A = [[a, -b], [b, a]] (every other pixel)
  const gxI = new Float32Array(W * H), gyI = new Float32Array(W * H)
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; gxI[i] = (p0[i + 1] - p0[i - 1]) * 0.5; gyI[i] = (p0[i + W] - p0[i - W]) * 0.5 }
  const cx = (W - 1) / 2, cy = (H - 1) / 2, m = 2
  let tx = lx, ty = ly, a = 1, bb = 0, err = 1
  for (let it = 0; it < 5; it++) {
    let h00 = 0, h01 = 0, h02 = 0, h03 = 0, h11 = 0, h12 = 0, h13 = 0, h22 = 0, h23 = 0, h33 = 0
    let g0 = 0, g1 = 0, g2 = 0, g3 = 0
    let n = 0, se = 0
    const st = it < 4 ? 2 : 1
    for (let y = m; y < H - m; y += st) {
      const ry = y - cy
      for (let x = m; x < W - m; x += st) {
        const rx = x - cx
        const px = cx + a * rx - bb * ry - tx, py = cy + bb * rx + a * ry - ty
        if (px < 1 || py < 1 || px >= W - 2 || py >= H - 2) continue
        const x0 = px | 0, y0 = py | 0, fx = px - x0, fy = py - y0
        const i = y0 * W + x0
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy
        const v = p0[i] * w00 + p0[i + 1] * w10 + p0[i + W] * w01 + p0[i + W + 1] * w11
        const Ix = gxI[i] * w00 + gxI[i + 1] * w10 + gxI[i + W] * w01 + gxI[i + W + 1] * w11
        const Iy = gyI[i] * w00 + gyI[i + 1] * w10 + gyI[i + W] * w01 + gyI[i + W + 1] * w11
        const e = v - c0[y * W + x]
        const j0 = -Ix, j1 = -Iy, j2 = Ix * rx + Iy * ry, j3 = -Ix * ry + Iy * rx
        h00 += j0 * j0; h01 += j0 * j1; h02 += j0 * j2; h03 += j0 * j3
        h11 += j1 * j1; h12 += j1 * j2; h13 += j1 * j3
        h22 += j2 * j2; h23 += j2 * j3; h33 += j3 * j3
        g0 += j0 * e; g1 += j1 * e; g2 += j2 * e; g3 += j3 * e
        se += Math.abs(e); n++
      }
    }
    if (n < 40) break
    err = se / n
    const lam = 1e-3 * Math.max(h00, h11, 1e-9)
    const d = solveN([[h00 + lam, h01, h02, h03], [h01, h11 + lam, h12, h13], [h02, h12, h22 + lam * 400, h23], [h03, h13, h23, h33 + lam * 400]], [-g0, -g1, -g2, -g3])
    if (!d || !d.every(Number.isFinite)) break
    // keep the coarse translation when the refinement runs away
    if (Math.abs(d[0]) > 3 || Math.abs(d[1]) > 3) break
    tx += d[0]; ty += d[1]; a += d[2]; bb += d[3]
    if (it >= 4 && Math.abs(d[0]) + Math.abs(d[1]) < 0.005 && Math.abs(d[2]) + Math.abs(d[3]) < 2e-5) break
  }
  const s = 1 / Math.max(1e-6, Math.hypot(a, bb))
  if (!Number.isFinite(s) || s < 0.75 || s > 1.33) return { dx: lx, dy: ly, ds: 1, dr: 0, err }
  return { dx: tx, dy: ty, ds: s, dr: Math.atan2(-bb, a), err }
}

// ------------------------------------------------------------------ helpers

/** Pearson correlation of two luma images (gain / offset invariant: an exposure jump keeps ≈ 1, a cut drops). */
export function lumaCorr(a: Uint8Array, b: Uint8Array): number {
  const n = a.length
  let sa = 0, sb = 0
  for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i] }
  const ma = sa / n, mb = sb / n
  let c = 0, va = 0, vb = 0
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; c += x * y; va += x * x; vb += y * y }
  return c / Math.sqrt(va * vb + 1e-9)
}
const invertFeat = (f: FrameFeat): FrameFeat => {
  const lum = new Uint8Array(f.lum.length)
  for (let i = 0; i < lum.length; i++) lum[i] = 255 - f.lum[i]
  return { ...f, lum, mean: 1 - f.mean, r: 1 - f.r, g: 1 - f.g, b: 1 - f.b }
}

/** How much a registered pair tells about the camera: 1 for a clean match, 0 when the residual
 *  shows the picture changed by itself (clean camera moves stay under ~0.04). */
const pairTrust = (err: number) => Math.max(0, Math.min(1, (0.09 - err) / 0.05))
const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }
const lin = (x: number) => Math.pow(Math.max(1e-4, x), 2.2)
const lumMean = (l: Uint8Array) => { let a = 0; for (let i = 0; i < l.length; i++) a += l[i]; return a / Math.max(1, l.length) / 255 }
/**
 * Exposure (linear stops, like AE's Exposure effect) that turns picture `ref` into one of mean
 * luma `target` (0..1), simulated on ref's own pixels: highlights that clip to white count (a
 * mean-luma ratio reads a +2.5 stop flash as +1.8).
 */
/** 5 %…95 % luma percentiles of a picture. */
function pctls(l: Uint8Array): number[] {
  const h = new Uint32Array(256); for (let i = 0; i < l.length; i++) h[l[i]]++
  const out: number[] = []; let c = 0, v = 0
  for (let q = 1; q <= 19; q++) { const t = q * 0.05 * l.length; while (v < 255 && c + h[v] < t) { c += h[v]; v++ } out.push(v) }
  return out
}
/**
 * How a flash frame relates to the untouched picture: white ADDED on top (a white solid in Add:
 * dark pixels lift as much as the mid tones) or an exposure (multiplied: dark stays dark).
 * Both fitted on the luma percentiles, so no pixel matching is needed.
 */
function flashModel(ref: Uint8Array, cur: Uint8Array): { add: number; addErr: number; mulErr: number } {
  const r = pctls(ref), q = pctls(cur)
  const err = (f: (v: number) => number) => r.reduce((a, v, i) => a + Math.abs(Math.min(255, f(v)) - q[i]), 0) / r.length
  let add = 0, addErr = Infinity
  for (let c = 0; c <= 255; c++) { const e = err(v => v + c); if (e < addErr) { addErr = e; add = c } }
  let mulErr = Infinity
  for (let g = 1; g <= 24; g *= 1.03) { const e = err(v => v * g); if (e < mulErr) mulErr = e }
  return { add: add / 255, addErr, mulErr }
}
/** Fraction of a picture clipped to white. */
const clipFrac = (l: Uint8Array) => { let n = 0; for (let i = 0; i < l.length; i++) if (l[i] >= 250) n++; return n / Math.max(1, l.length) }

function stopsTo(ref: ArrayLike<number>, target: number): number {
  const tgt = target * 255, n = Math.ceil(ref.length / 2)
  const m = (sv: number) => { const g = Math.pow(2, sv / 2.2); let a = 0; for (let i = 0; i < ref.length; i += 2) a += Math.min(255, ref[i] * g); return a / n }
  let lo = -6, hi = 6
  if (m(hi) <= tgt) return hi
  if (m(lo) >= tgt) return lo
  for (let it = 0; it < 20; it++) { const mid = (lo + hi) / 2; if (m(mid) < tgt) lo = mid; else hi = mid }
  return (lo + hi) / 2
}
/** Gaussian blur (σ in px) of a luma picture W×H, edges clamped. */
function gaussLum(l: ArrayLike<number>, W: number, H: number, sg: number): Float32Array {
  const r = Math.ceil(3 * sg), k: number[] = []
  let ks = 0
  for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sg * sg)); k.push(v); ks += v }
  const a = new Float32Array(W * H), out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let v = 0; for (let i = -r; i <= r; i++) v += l[y * W + Math.min(W - 1, Math.max(0, x + i))] * k[i + r]; a[y * W + x] = v / ks }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let v = 0; for (let i = -r; i <= r; i++) v += a[Math.min(H - 1, Math.max(0, y + i)) * W + x] * k[i + r]; out[y * W + x] = v / ks }
  return out
}
/** Mean luma (0..1) of a frame, on its small RGB picture when it has one. */
function fLum(f: FrameFeat): number {
  const c = f.rgb
  if (!c) return lumMean(f.lum)
  let a = 0
  for (let i = 0; i < c.length; i += 3) a += c[i] * 0.2126 + c[i + 1] * 0.7152 + c[i + 2] * 0.0722
  return a / Math.max(1, c.length / 3) / 255
}
/**
 * stopsTo on a frame: per channel when it has its RGB picture (Exposure clips each channel on its
 * own, so a coloured picture reaches a given brightness only with more stops than its luma says).
 */
function expStops(ref: FrameFeat, target: number): number {
  const c = ref.rgb
  if (!c) return stopsTo(ref.lum, target)
  const tgt = target * 255, n = Math.max(1, c.length / 3)
  const m = (sv: number) => { const g = Math.pow(2, sv / 2.2); let a = 0; for (let i = 0; i < c.length; i += 3) a += Math.min(255, c[i] * g) * 0.2126 + Math.min(255, c[i + 1] * g) * 0.7152 + Math.min(255, c[i + 2] * g) * 0.0722; return a / n }
  let lo = -6, hi = 6
  if (m(hi) <= tgt) return hi
  if (m(lo) >= tgt) return lo
  for (let it = 0; it < 20; it++) { const mid = (lo + hi) / 2; if (m(mid) < tgt) lo = mid; else hi = mid }
  return (lo + hi) / 2
}
function linFit(xs: number[], ys: number[]): { a: number; b: number } {
  const n = xs.length
  if (n < 2) return { a: ys[0] ?? 0, b: 0 }
  let sx = 0, sy = 0, sxx = 0, sxy = 0
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i] }
  const d = n * sxx - sx * sx
  const b = Math.abs(d) < 1e-12 ? 0 : (n * sxy - sx * sy) / d
  return { a: (sy - b * sx) / n, b }
}

// ------------------------------------------------------------------ results

export interface CurveKey { t: number; v: number }
export interface MeasuredTransition {
  type: 'slide_bounce' | 'lens_blur_pulse' | 'flash' | 'blur' | 'dissolve' | 'invert' | 'glitch'
  /** Slide axis (when known); for a slide whose shift is too small to measure it comes from the blur direction. */
  axis?: 'x' | 'y'
  /** Absolute times (s): first affected frame, peak, last affected frame; the cut it sits on. */
  start: number; peak: number; end: number; cut: number | null
  /** Screen-space shift (comp px, x right / y up) per frame, absolute times; 0 when settled. */
  offsetX?: CurveKey[]; offsetY?: CurveKey[]
  /** Exposure in stops per frame (absolute times). */
  exposure?: CurveKey[]
  /** Blur per frame (comp px) and its direction (deg, 0 = horizontal, 90 = vertical; -1 = round). */
  blur?: CurveKey[]; blurAngle?: number
  /** Glitch: RGB split per frame (comp px each channel moves). */
  split?: CurveKey[]
  /** Flash of white ADDED on top (a white solid in Add): its opacity per frame (0..1). */
  white?: CurveKey[]
}
export interface ShotCamera {
  /** Times relative to the shot start; x/y comp px (y-up), scale ratio, rotation deg (clockwise +). */
  t: number[]; x: number[]; y: number[]; scale: number[]; rot: number[]
  shake: number; travel: number; zoom: number
  /** Peak speed of the move (comp px per frame at the frame edge) — motion blur when fast. */
  peakSpeed: number
  /** True when the high-frequency part is a real shake (several oscillations through the shot). */
  shakeOn: boolean
}
export interface TextOverlay {
  start: number; end: number; box: [number, number, number, number]; glow: number; bright: number
  /** The letters alone (the box also holds their shadow / glow), 0..1 of the frame. */
  ink?: [number, number, number, number]
}
/**
 * Speed of the CONTENT through a shot (camera removed). `level` is the content motion
 * when the camera is still (≈ px per analysis frame); `frozen` = the footage is in heavy
 * slow motion (e.g. 960 fps frames played at 30), where a ramp can't be seen in the pixels:
 * then `ratio` is null and the builder uses the editor's recipe (decelerate).
 */
export interface SpeedRamp { ratio: number | null; conf: number; curve: number[]; level: number; frozen: boolean }
export interface FullMeasure {
  fps: number
  cuts: number[]
  flashes: number[]
  bounds: number[]
  camera: (ShotCamera | null)[]
  transitions: MeasuredTransition[]
  texts: TextOverlay[]
  speed: (SpeedRamp | null)[]
  /** Mean luma per frame (0..1) — handy for reports. */
  luma: number[]
}

// ------------------------------------------------------------------ main

/**
 * `frames[k]` is frame k at `fps`; W×H the luma size; compW×compH the reference size.
 * `onProgress` gets 0..1 (registration dominates).
 */
export async function analyzeFrames(frames0: FrameFeat[], fps: number, W: number, H: number, compW: number, compH: number,
  onProgress: (p: number) => void = () => { }, isCancelled: () => boolean = () => false): Promise<FullMeasure> {
  const N = frames0.length
  const F = 1 / fps
  const toComp = compW / W
  const transitions: MeasuredTransition[] = []
  // ---------------- inverted frames (invert flashes of 1-4 frames) ----------------
  // a negative of the picture flips the luma (correlation ≈ -1 with the frame before) and
  // flips back a few frames later: no cut, an "invert" accent. The rest of the analysis
  // sees those frames un-inverted.
  const frames = frames0.slice()
  const wasInv = new Uint8Array(N)
  const corrPrev = new Array<number>(N).fill(1)
  for (let k = 1; k < N; k++) corrPrev[k] = lumaCorr(frames0[k - 1].lum, frames0[k].lum)
  for (let k = 1; k < N - 1; k++) {
    if (corrPrev[k] > -0.5) continue
    const maxJ = Math.max(2, Math.round(fps * 0.07))
    for (let j = 1; j <= maxJ && k + j < N; j++) if (corrPrev[k + j] < -0.5) {
      for (let q = k; q < k + j; q++) { frames[q] = invertFeat(frames0[q]); wasInv[q] = 1 }
      transitions.push({ type: 'invert', start: +(k * F).toFixed(3), peak: +(k * F).toFixed(3), end: +((k + j - 1) * F).toFixed(3), cut: null })
      corrPrev[k] = lumaCorr(frames[k - 1].lum, frames[k].lum); corrPrev[k + j] = lumaCorr(frames[k + j - 1].lum, frames[k + j].lum)
      k += j
      break
    }
  }
  const luma = frames.map(f => f.mean)
  // ---------------- cuts (exact frame) ----------------
  const diff = new Array<number>(N).fill(0)
  for (let k = 1; k < N; k++) {
    const p = frames[k - 1].lum, c = frames[k].lum
    let s = 0; for (let i = 0; i < c.length; i++) s += Math.abs(c[i] - p[i])
    diff[k] = s / c.length / 255
  }
  const half = Math.max(4, Math.round(fps * 0.14))
  // white flashes: bright spike over the local median that falls back quickly
  const flashes: number[] = []
  const fWin = Math.max(3, Math.round(fps * 0.25))
  for (let k = 1; k < N - 1; k++) {
    const win = luma.slice(Math.max(0, k - fWin), Math.min(N, k + fWin + 1))
    if (luma[k] - median(win) > 0.22 && luma[k] > 0.6 && luma[k] >= luma[k - 1] && luma[k] >= luma[k + 1]) {
      const t = k * F
      if (!flashes.length || t - flashes[flashes.length - 1] > 0.2) flashes.push(+t.toFixed(3))
    }
  }
  const cand: number[] = [], flick: number[] = []
  for (let k = 1; k < N; k++) {
    const loc: number[] = []
    for (let j = Math.max(1, k - half); j <= Math.min(N - 1, k + half); j++) if (Math.abs(j - k) > 2) loc.push(diff[j])
    const md = median(loc)
    if (diff[k] > Math.max(0.05, 4 * md)) {
      // the same picture brighter / darker / slightly displaced (exposure jump, glitch
      // flicker) keeps its structure: no cut
      if (corrPrev[k] > 0.95) flick.push(k)
      else cand.push(k)
    } else if (diff[k] > 0.04 && corrPrev[k] < 0.5) {
      // a cut under a flash: the fading flash changes every frame around it a lot (that hides
      // the cut in the size of the change), but only the cut breaks the picture's structure
      const nb = [k - 2, k - 1, k + 1, k + 2].filter(j => j >= 1 && j < N).map(j => corrPrev[j])
      if (nb.length >= 2 && Math.min(...nb) > 0.85) cand.push(k)
    }
  }
  // one cut per cluster (a transition touches the frame before the cut): the biggest change
  const cutsK: number[] = []
  for (let i = 0; i < cand.length;) {
    // a transition also changes the frame before the cut (shifted / blurred / brighter old
    // shot): the cut is the biggest change of the cluster
    let j = i
    while (j + 1 < cand.length && cand[j + 1] - cand[j] <= 3) j++
    let bk = cand[i]
    for (let q = i + 1; q <= j; q++) if (diff[cand[q]] > diff[bk]) bk = cand[q]
    // a white flash on the cut: if the flash frame already shows the new shot, the cut is
    // there; a full white frame hides the cut → compare the pictures before and after it
    const fl = flashes.some(f => Math.abs(f - bk * F) < 0.1)
    const newAlready = () => {
      if (bk + 1 >= N) return true
      const e0 = registerPair(frames[bk - 1].lum, frames[bk].lum, W, H).err, e1 = registerPair(frames[bk].lum, frames[bk + 1].lum, W, H).err
      return e1 < 0.5 * e0
    }
    if (!fl || newAlready()) cutsK.push(bk)
    else {
      let a = bk - 1, b = bk + 1
      while (b < N - 1 && luma[b] - median(luma.slice(Math.max(0, bk - fWin), bk)) > 0.15) b++
      if (a >= 0 && b < N) {
        const p = frames[a].lum, c = frames[b].lum
        let q = 0; for (let x = 0; x < c.length; x++) q += Math.abs(c[x] - p[x])
        if (q / c.length / 255 > 0.09) cutsK.push(b)
      }
    }
    i = j + 1
  }
  // ---------------- glitch bursts ----------------
  // a glitch accent (Twitch / RGB split / block shift), often across a cut: frames whose red and
  // blue pictures slide apart, and/or several "flicker" frames (structure kept, big change) within
  // a fraction of a second. A flash fading out also flickers, but always one way (not a glitch).
  {
    const gap = Math.max(3, Math.round(fps * 0.15))
    const isSplit = (k: number) => Math.abs(frames0[k].split ?? 0) >= 1 && (frames0[k].splitGain ?? 0) > 0.12
    const marks = [...new Set([...flick, ...Array.from({ length: N }, (_, k) => k).filter(isSplit)])].sort((a, b) => a - b)
    const splitPx = (k: number) => isSplit(k) ? Math.abs(frames0[k].split!) * (compW / (W * 2)) / 2 : 0
    for (let i = 0; i < marks.length;) {
      let j = i
      while (j + 1 < marks.length && marks[j + 1] - marks[j] <= gap) j++
      const ks = marks.slice(i, j + 1)
      const nSplit = ks.filter(isSplit).length
      const dl = ks.map(k => luma[k] - luma[Math.max(0, k - 1)])
      const oneWay = dl.every(v => v <= 0.002) || dl.every(v => v >= -0.002)
      if (nSplit >= 1 || (ks.length >= 2 && !oneWay)) {
        const k0 = ks[0], k1 = ks[ks.length - 1]
        const cut = cutsK.find(c => c >= k0 && c <= k1 + gap)
        const end = cut !== undefined && cut > k1 ? cut - 1 : k1
        const split: CurveKey[] = nSplit ? Array.from({ length: end - k0 + 1 }, (_, q) => ({ t: +((k0 + q) * F).toFixed(4), v: +splitPx(k0 + q).toFixed(1) })) : []
        transitions.push({ type: 'glitch', start: +(k0 * F).toFixed(3), peak: +(((k0 + end) / 2) * F).toFixed(3), end: +(end * F).toFixed(3), cut: cut !== undefined ? +(cut * F).toFixed(3) : null, ...(split.length ? { split } : {}) })
      }
      i = j + 1
    }
  }
  // ---------------- dissolves (cross-fades) ----------------
  // a frame inside a dissolve is a mix of the pictures a few frames before and after it,
  // with a mix weight that grows steadily through the transition. One cut per dissolve
  // (where the new shot passes 50 %).
  {
    const d = Math.max(3, Math.round(fps * 0.1))
    const al = new Float32Array(N).fill(-1)
    for (let k = d; k < N - d; k++) {
      const A = frames[k - d].lum, B = frames[k + d].lum, C = frames[k].lum
      let D = 0
      for (let i = 0; i < C.length; i += 2) D += Math.abs(B[i] - A[i])
      if (D / (C.length / 2) / 255 < 0.1) continue
      let num = 0, den = 0
      for (let i = 0; i < C.length; i++) { const ba = B[i] - A[i]; num += (C[i] - A[i]) * ba; den += ba * ba }
      const x = num / (den + 1e-9)
      if (x < 0.1 || x > 0.9) continue
      let em = 0, ea = 0, eb = 0
      for (let i = 0; i < C.length; i++) { em += Math.abs(C[i] - (A[i] + x * (B[i] - A[i]))); ea += Math.abs(C[i] - A[i]); eb += Math.abs(C[i] - B[i]) }
      if (em / Math.max(1e-6, Math.min(ea, eb)) < 0.5) al[k] = x
    }
    const minRun = Math.max(4, Math.round(fps * 0.08))
    for (let k = 0; k < N;) {
      if (al[k] < 0) { k++; continue }
      let e = k; while (e + 1 < N && al[e + 1] >= 0) e++
      const ks: number[] = [], vs: number[] = []
      for (let q = k; q <= e; q++) { ks.push(q); vs.push(al[q]) }
      const f = linFit(ks, vs)
      const span = vs[vs.length - 1] - vs[0]
      // a real dissolve: long enough, the mix moves from the old shot to the new one
      // (a collage / double exposure keeps a constant mix)
      if (e - k + 1 >= minRun && span >= 0.3 && f.b > 0 && !cutsK.some(c => c > k - d && c <= e + d)) {
        const s0 = Math.max(0, Math.round(-f.a / f.b)), s1 = Math.min(N - 1, Math.round((1 - f.a) / f.b))
        let mid = Math.min(e + d, Math.max(k, Math.round((0.5 - f.a) / f.b)))
        let ks = Math.max(s0, k - d), ke = Math.min(s1, e + d)
        // the mix measured against frames that are themselves mixed spreads the dissolve over a
        // few extra frames: measure it again against the pure shots on both sides
        const a0 = k - d - 1, b0 = e + d + 1
        if (a0 >= 0 && b0 < N && !cutsK.some(c => c > a0 && c <= b0)) {
          const P = frames[a0].lum, Q = frames[b0].lum
          let den = 0; for (let i = 0; i < P.length; i++) den += (Q[i] - P[i]) ** 2
          const mix = (j: number) => { const C = frames[j].lum; let num = 0; for (let i = 0; i < C.length; i++) num += (C[i] - P[i]) * (Q[i] - P[i]); return num / Math.max(1e-9, den) }
          const m = Array.from({ length: b0 - a0 + 1 }, (_, q) => mix(a0 + q))
          // straight line through the mixed frames: where it leaves 0 and reaches 1 (between frames)
          const pts = m.map((v, q) => [a0 + q, v]).filter(([, v]) => v > 0.04 && v < 0.96)
          if (pts.length >= 2) {
            const n = pts.length, mx = pts.reduce((t, p) => t + p[0], 0) / n, my = pts.reduce((t, p) => t + p[1], 0) / n
            let sxy = 0, sxx = 0; for (const [x, y] of pts) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2 }
            const b = sxy / Math.max(1e-9, sxx), a = my - b * mx
            const fs = -a / b, fe = (1 - a) / b
            if (b > 0 && fs > a0 - 0.5 && fe < b0 + 0.5) { ks = fs; ke = fe; mid = Math.round((0.5 - a) / b) }
          }
        }
        transitions.push({ type: 'dissolve', start: +(ks * F).toFixed(3), peak: +(mid * F).toFixed(3), end: +(ke * F).toFixed(3), cut: +(mid * F).toFixed(3) })
        cutsK.push(mid)
      }
      k = e + 1
    }
    cutsK.sort((x, y) => x - y)
  }
  // ---------------- blur pulses (lens-blur "breaths" on a cut or mid-shot) ----------------
  // sharpness of every frame vs the sharpest frames of ITS OWN shot nearby (shots differ in detail)
  const sharp = frames.map(f => f.gx + f.gy)
  const ls = sharp.map(v => Math.log(v + 1e-9))
  const pulseR = Math.max(3, Math.round(fps * 0.3))
  const featToComp = compW / (W * 2)
  const blurPx = (ratio: number) => +(Math.sqrt(Math.max(0, 1 / Math.max(0.02, ratio) - 1)) * 1.6 * featToComp).toFixed(1)
  // a blurred picture clips less of its whites than the sharp one an exposure is simulated on:
  // the stops the blur alone accounts for (on luma, the reference blurred as much)
  const blurClip = (ref: Uint8Array, target: number, b: number, e: number) => {
    const sg = Math.sqrt(Math.max(0, 1 / Math.max(0.02, b) - 1)) * 0.8
    return b < 0.6 && e > 0.1 && sg > 0.3 ? Math.max(0, stopsTo(ref, target) - stopsTo(gaussLum(ref, W, H, sg), target)) : 0
  }
  const inDissolve = (k: number) => transitions.some(x => x.type === 'dissolve' && k * F >= x.start - 2 * F && k * F <= x.end + 2 * F)
  const findPulses = () => {
    const shotOf = new Int32Array(N)
    const bk = [0, ...cutsK, N]
    for (let si = 0; si < bk.length - 1; si++) for (let k = bk[si]; k < bk[si + 1]; k++) shotOf[k] = si
    const ref90 = ls.map((_, k) => { const w: number[] = []; for (let j = Math.max(0, k - pulseR); j <= Math.min(N - 1, k + pulseR); j++) if (shotOf[j] === shotOf[k]) w.push(ls[j]); w.sort((x, y) => x - y); return w[Math.min(w.length - 1, Math.floor(w.length * 0.9))] })
    const dip = ls.map((v, k) => Math.min(1, Math.exp(v - ref90[k])))
    const list: MeasuredTransition[] = []
    const mark = new Uint8Array(N)
    for (let k = 2; k < N - 2; k++) {
      if (dip[k] > 0.55 || dip[k] > dip[k - 1] || dip[k] > dip[k + 1]) continue
      let a = k, b = k
      while (a > 0 && dip[a - 1] < 0.85) a--
      while (b < N - 1 && dip[b + 1] < 0.85) b++
      if (b - a < 3) continue
      // a dissolve softens the picture too: not a pulse
      if (inDissolve(k)) { k = b; continue }
      // a pulse is blurred on both sides of its peak; a transition that starts on a cut is not
      const cut = cutsK.find(c => c >= a - 1 && c <= b + 1)
      if (cut !== undefined && (cut - a < 3 || b - cut < 3)) { k = b; continue }
      // exposure against the nearest untouched frame of the frame's OWN shot (on a cut, the shot
      // before is another picture)
      const kB = a - 1 >= 0 ? a - 1 : Math.min(N - 1, b + 1), kA = b + 1 < N ? b + 1 : Math.max(0, a - 1)
      const exposure: CurveKey[] = [], blur: CurveKey[] = []
      for (let j = a; j <= b; j++) {
        const kr = cut === undefined ? (j - a <= b - j ? kB : kA) : j < cut ? kB : kA
        const tl = fLum(frames[j]), e = expStops(frames[kr], tl)
        exposure.push({ t: +(j * F).toFixed(4), v: +(e - blurClip(frames[kr].lum, tl, dip[j], e)).toFixed(2) })
        blur.push({ t: +(j * F).toFixed(4), v: blurPx(dip[j]) })
        mark[j] = 1
      }
      list.push({ type: 'lens_blur_pulse', start: +(a * F).toFixed(3), peak: +(k * F).toFixed(3), end: +(b * F).toFixed(3), cut: cut !== undefined ? +(cut * F).toFixed(3) : null, exposure, blur, blurAngle: -1 })
      k = b
    }
    return { list, mark }
  }
  let pulses = findPulses()
  // a cut hidden inside a pulse / time slice (the blur hides the change on every frame):
  // the pictures just before and just after the pulse are different shots
  {
    let added = false
    for (const p of pulses.list) {
      if (p.cut !== null) continue
      const a = Math.round(p.start / F), b = Math.round(p.end / F)
      const i0 = a - 2, i1 = b + 2, g = i1 - i0
      if (i0 < 0 || i1 >= N) continue
      const across = registerPair(frames[i0].lum, frames[i1].lum, W, H).err
      // how much the same shot changes over as many frames, before and after the pulse
      // the same shot over as many frames before / after (a window that itself spans a cut — one
      // not found yet — says nothing about how much the shot changes: left out)
      const refs: number[] = [], cRefs: number[] = []
      for (const [x0, x1] of [[i0 - g, i0], [i1, i1 + g]]) {
        if (x0 < 0 || x1 >= N || cutsK.some(c => c > x0 && c <= x1)) continue
        const cr = lumaCorr(frames[x0].lum, frames[x1].lum)
        if (cr < 0.35) continue
        cRefs.push(cr); refs.push(registerPair(frames[x0].lum, frames[x1].lum, W, H).err)
      }
      const ref = refs.length ? Math.max(...refs) : 0.03
      const cAcross = lumaCorr(frames[i0].lum, frames[i1].lum)
      // a smear along one axis inside the "pulse" = a slide transition, so a cut is in it
      const out = [...frames.slice(Math.max(0, a - pulseR), a), ...frames.slice(b + 1, b + 1 + pulseR)]
      const mgx = median(out.map(f => f.gx)) || 1e-9, mgy = median(out.map(f => f.gy)) || 1e-9
      let an = 0, an_n = 0
      for (let k = a; k <= b; k++) { const rx = frames[k].gx / mgx, ry = frames[k].gy / mgy; if (Math.min(rx, ry) < 0.3) { an += Math.log((rx + 2e-3) / (ry + 2e-3)); an_n++ } }
      const directional = an_n >= 2 && Math.abs(an / an_n) > 0.9
      const hidden = cAcross < 0.7 && ((across > 0.1 && across > 2.5 * ref) || (cRefs.length > 0 && cAcross < Math.min(...cRefs) - 0.15) || directional)
      if (hidden) {
        // the biggest change inside the pulse (an un-inverted invert frame is not exact: skip those)
        // (an exposure flicker keeps the picture: weigh the change by how little of it survives)
        const chg = (k: number) => diff[k] * (1 - Math.max(0, corrPrev[k]))
        let bk = -1
        for (let k = Math.max(1, a - 1); k <= Math.min(N - 1, b + 1); k++) if (!wasInv[k] && !wasInv[k - 1] && !cutsK.includes(k) && (bk < 0 || chg(k) > chg(bk))) bk = k
        if (bk > 0 && !cutsK.includes(bk)) { cutsK.push(bk); added = true }
      }
    }
    if (added) { cutsK.sort((x, y) => x - y); pulses = findPulses() }
  }
  transitions.push(...pulses.list)
  const inPulse = pulses.mark
  const cuts = cutsK.map(k => +(k * F).toFixed(3))
  const boundsK = [0, ...cutsK, N]
  // ---------------- per-frame registration ----------------
  const isCut = new Set(cutsK)
  const pm: (PairMotion | null)[] = new Array(N).fill(null)
  for (let k = 1; k < N; k++) {
    if (isCut.has(k)) continue
    pm[k] = registerPair(frames[k - 1].lum, frames[k].lum, W, H)
    if (k % 24 === 0) { if (isCancelled()) throw new Error('Cancelled'); onProgress(0.85 * k / N); await new Promise(r => setTimeout(r, 0)) }
  }
  const flatSharp = 0.05 * median(sharp)
  // per-shot axis sharpness reference (for the blur direction on a cut)
  const shotRefG = (ka: number, kb: number) => {
    const xs: number[] = [], ys: number[] = []
    for (let k = ka; k < kb; k++) if (!inPulse[k]) { xs.push(frames[k].gx); ys.push(frames[k].gy) }
    if (xs.length < 3) for (let k = ka; k < kb; k++) { xs.push(frames[k].gx); ys.push(frames[k].gy) }
    xs.sort((p, q) => p - q); ys.sort((p, q) => p - q)
    return { gx: xs[Math.floor(xs.length * 0.9)] || 1e-9, gy: ys[Math.floor(ys.length * 0.9)] || 1e-9 }
  }
  // ---------------- transitions around each cut + camera per shot ----------------
  const camera: (ShotCamera | null)[] = []
  const speed: (SpeedRamp | null)[] = []
  for (let si = 0; si < boundsK.length - 1; si++) {
    const ka = boundsK[si], kb = boundsK[si + 1] // [ka, kb)
    const len = kb - ka
    if (len < 4) { camera.push(null); speed.push(null); continue }
    // cumulative similarity (complex form around the centre): z' = c + B (z - c) + D
    const cum: { ar: number; ai: number; dx: number; dy: number }[] = [{ ar: 1, ai: 0, dx: 0, dy: 0 }]
    let trustSum = 0, trustN = 0
    for (let k = ka + 1; k < kb; k++) {
      const m = pm[k], prev = cum[cum.length - 1]
      if (!m) { cum.push({ ...prev }); continue }
      // a pair the similarity does not explain (big residual: the picture changed by itself —
      // characters, 3D game cameras, flash frames) says little about the editor's camera;
      // a black / flat picture has nothing to register at all
      const w = Math.min(sharp[k - 1], sharp[k]) < flatSharp ? 0 : pairTrust(m.err)
      trustSum += w; trustN++
      const ds = Math.exp(Math.log(m.ds) * w), dr = m.dr * w
      const br = ds * Math.cos(dr), bi = ds * Math.sin(dr)
      cum.push({ ar: br * prev.ar - bi * prev.ai, ai: br * prev.ai + bi * prev.ar, dx: br * prev.dx - bi * prev.dy + m.dx * w, dy: br * prev.dy + bi * prev.dx + m.dy * w })
    }
    // ---- drift: a chain of pairs adds up their small errors, and loses what the untrusted pairs
    // (glitch, flash, dissolve frames) could not measure. Register the frames straight to one calm
    // frame of the shot and pull the chain onto those direct measurements (spread in between).
    if (cum.some(c => Math.hypot(c.dx, c.dy) > 0.3 || Math.abs(Math.hypot(c.ar, c.ai) - 1) > 0.002 || Math.abs(Math.atan2(c.ai, c.ar)) > 1e-3)) {
      let ir = -1, bestS = 0.5
      for (let i = 0; i < len; i++) {
        const k = ka + i
        if (inPulse[k] || sharp[k] < flatSharp) continue
        const tA = i > 0 && pm[k] ? pairTrust(pm[k]!.err) : -1, tB = i + 1 < len && pm[k + 1] ? pairTrust(pm[k + 1]!.err) : -1
        const sc = Math.min(tA < 0 ? tB : tA, tB < 0 ? tA : tB) - 0.001 * Math.abs(i - len / 2)
        if (sc > bestS) { bestS = sc; ir = i }
      }
      if (ir >= 0) {
        type Sim = { ar: number; ai: number; dx: number; dy: number }
        const R = cum[ir], dl: (Sim | null)[] = cum.map(() => null)
        dl[ir] = { ar: 0, ai: 0, dx: 0, dy: 0 }
        for (let i = 0; i < len; i++) {
          const k = ka + i
          if (i === ir || sharp[k] < flatSharp) continue
          const m = registerPair(frames[ka + ir].lum, frames[k].lum, W, H)
          if (pairTrust(m.err) < 0.95) continue
          const br = m.ds * Math.cos(m.dr), bi = m.ds * Math.sin(m.dr), c = cum[i]
          const e = { ar: br * R.ar - bi * R.ai - c.ar, ai: br * R.ai + bi * R.ar - c.ai, dx: br * R.dx - bi * R.dy + m.dx - c.dx, dy: br * R.dy + bi * R.dx + m.dy - c.dy }
          // a fix for drift, not another measurement: far from the chain = registered on something else
          if (Math.hypot(e.dx, e.dy) > 0.06 * W || Math.hypot(e.ar, e.ai) > 0.05) continue
          dl[i] = e
        }
        const known = dl.map((v, i) => (v ? i : -1)).filter(i => i >= 0)
        for (let i = 0; i < len; i++) {
          let e = dl[i]
          if (!e) {
            let p = -1, q = -1
            for (const j of known) { if (j < i) p = j; else if (q < 0) q = j }
            const A = dl[p < 0 ? q : p]!, B = dl[q < 0 ? p : q]!, t = p < 0 || q < 0 ? 0 : (i - p) / (q - p)
            e = { ar: A.ar + (B.ar - A.ar) * t, ai: A.ai + (B.ai - A.ai) * t, dx: A.dx + (B.dx - A.dx) * t, dy: A.dy + (B.dy - A.dy) * t }
          }
          const c = cum[i]
          cum[i] = { ar: c.ar + e.ar, ai: c.ai + e.ai, dx: c.dx + e.dx, dy: c.dy + e.dy }
        }
        // frames a glitch or a dissolve's mix spoils at the ends of the shot hold the nearest
        // measured position, and that is where the shot starts
        // (a glitch's displaced blocks and split channels still register, just to the wrong place)
        // (its fading tail, a split of a few px, still registers right)
        const splitAt = (x: MeasuredTransition, k: number) => x.split?.find(q => Math.abs(q.t - k * F) < F / 2)?.v
        const inDiss = (k: number) => transitions.some(x => (x.type === 'dissolve' && k * F > x.start + 0.25 * F && k * F < x.end - 0.25 * F) || (x.type === 'glitch' && k * F > x.start - 0.25 * F && k * F < x.end - 0.25 * F && (splitAt(x, k) ?? Infinity) >= 0.009 * compW))
        const tr = (k: number) => (k > ka && k < kb && pm[k] && Math.min(sharp[k - 1], sharp[k]) >= flatSharp ? pairTrust(pm[k]!.err) : 0)
        const meas = (i: number) => !inDiss(ka + i) && (dl[i] !== null || Math.max(tr(ka + i), tr(ka + i + 1)) >= 0.8)
        // (only frames a transition spoils: other weak pairs still count a little in the chain)
        let j0 = 0, j1 = len - 1
        while (j0 < len - 1 && inDiss(ka + j0)) j0++
        while (j1 > j0 && inDiss(ka + j1)) j1--
        // (next to a shake, the nearest measured frame is anywhere in the shake: hold where the
        // camera rests at the other end of the shot when it is still there, else the shake's middle)
        const run = (from: number, dir: 1 | -1, n: number) => { const r: number[] = []; for (let i = from; i >= 0 && i < len && r.length < n; i += dir) if (meas(i)) r.push(i); return r }
        const holdAt = (from: number, dir: 1 | -1): Sim => {
          const idx = run(from, dir, 8), far = run(dir > 0 ? j1 : j0, dir > 0 ? -1 : 1, 6)
          const pick = (f: (c: Sim) => number, tol: number) => {
            const v = idx.map(i => f(cum[i]))
            let sc = 0
            for (let q = 2; q < v.length; q++) if ((v[q] - v[q - 1]) * (v[q - 1] - v[q - 2]) < 0) sc++
            if (sc < 3) return v[0]
            const w = far.map(i => f(cum[i]))
            return far.length >= 4 && Math.max(...w) - Math.min(...w) < tol ? w.reduce((a, b) => a + b, 0) / w.length : median(v)
          }
          return { ar: pick(c => c.ar, 2e-3), ai: pick(c => c.ai, 2e-3), dx: pick(c => c.dx, 0.5), dy: pick(c => c.dy, 0.5) }
        }
        if (j0 > 0) { const h = holdAt(j0, 1); for (let i = 0; i < j0; i++) cum[i] = { ...h } }
        if (j1 < len - 1) { const h = holdAt(j1, -1); for (let i = j1 + 1; i < len; i++) cum[i] = { ...h } }
        // the shot's first frame back to the identity: T_i ∘ T_0⁻¹
        const z = cum[0], n0 = z.ar * z.ar + z.ai * z.ai, ur = z.ar / n0, ui = -z.ai / n0
        for (let i = 0; i < len; i++) {
          const c = cum[i], ar = c.ar * ur - c.ai * ui, ai = c.ar * ui + c.ai * ur
          cum[i] = { ar, ai, dx: c.dx - (ar * z.dx - ai * z.dy), dy: c.dy - (ar * z.dy + ai * z.dx) }
        }
      }
    }
    const X = cum.map(c => c.dx * toComp), Y = cum.map(c => -c.dy * toComp)
    const S = cum.map(c => Math.hypot(c.ar, c.ai)), Rd = cum.map(c => Math.atan2(c.ai, c.ar) * 180 / Math.PI)
    // ---- transition window right after the cut ----
    // a slide / bounce is a fast push one way then back, on top of the (smooth) camera:
    // the velocity relative to the settled camera velocity changes sign with two big lobes
    const wEnd = Math.max(3, Math.min(Math.round(fps * 0.42), Math.floor(len * 0.7)))
    const settled: number[] = []
    for (let i = wEnd; i < Math.min(len, wEnd + Math.round(fps * 0.3)); i++) if (!inPulse[ka + i]) settled.push(i)
    let offX: CurveKey[] = [], offY: CurveKey[] = []
    let bounce = false, slideAxis: 'x' | 'y' | null = null
    // blur direction right after the cut, against the shot's own sharpness per axis:
    // a slide smears along its axis (directional blur), a lens-blur pulse softens evenly
    let dirAxis: 'x' | 'y' | null = null
    let dirAn = 0
    if (si > 0 && len >= 6) {
      const rg = shotRefG(ka + Math.min(len - 1, Math.max(4, Math.round(fps * 0.25))), kb)
      let acc = 0, n = 0, soft = 1
      for (let i = 0; i <= 3 && i < len; i++) {
        const k = ka + i, rx = frames[k].gx / rg.gx, ry = frames[k].gy / rg.gy
        acc += Math.log((rx + 2e-3) / (ry + 2e-3)); n++; soft = Math.min(soft, Math.max(rx, ry))
      }
      const an = acc / Math.max(1, n)
      dirAn = soft < 0.7 ? an : 0
      if (soft < 0.5) dirAxis = an < -0.9 ? 'x' : an > 0.9 ? 'y' : null
    }
    const pulseIdx = () => transitions.findIndex(x => x.type === 'lens_blur_pulse' && x.cut !== null && Math.abs(x.cut - ka * F) < 1.5 * F)
    if (dirAxis && pulseIdx() >= 0) transitions.splice(pulseIdx(), 1)
    const pulseOnCut = pulseIdx() >= 0
    if (si > 0 && !pulseOnCut && settled.length >= 3 && wEnd < len) {
      const lobes = (P: number[], vs: number) => {
        const out: { sum: number; i0: number; i1: number; pk: number }[] = []
        let cur: { sum: number; i0: number; i1: number; pk: number } | null = null
        for (let i = 1; i <= wEnd; i++) {
          const u = P[i] - P[i - 1] - vs
          if (Math.abs(u) < 1.5) continue
          if (cur && Math.sign(u) !== Math.sign(cur.sum)) { out.push(cur); cur = null }
          if (!cur) cur = { sum: 0, i0: i, i1: i, pk: 0 }
          cur.sum += u; cur.i1 = i; cur.pk = Math.max(cur.pk, Math.abs(u))
        }
        if (cur) out.push(cur)
        return out
      }
      const fx = linFit(settled, settled.map(i => X[i])), fy = linFit(settled, settled.map(i => Y[i]))
      const pick = (L: ReturnType<typeof lobes>) => L.reduce((m, l, i) => (Math.abs(l.sum) > Math.abs(L[m]?.sum ?? 0) ? i : m), 0)
      const lx = lobes(X, fx.b), ly = lobes(Y, fy.b)
      const mx = lx.length ? Math.abs(lx[pick(lx)].sum) / compW : 0, my = ly.length ? Math.abs(ly[pick(ly)].sum) / compH : 0
      const axis: 'x' | 'y' = my >= mx ? 'y' : 'x'
      const L = axis === 'y' ? ly : lx, side = axis === 'y' ? compH : compW
      if (L.length) {
        const mi = pick(L), M = L[mi]
        // a slide: a big, fast push that starts on the cut (a camera ease is slower and longer)
        const fast = Math.abs(M.sum) > 0.05 * side && M.pk > 0.015 * side && M.i0 <= 3
        const back = L.some((l, i) => i !== mi && Math.sign(l.sum) !== Math.sign(M.sum) && Math.abs(l.sum) > 0.1 * Math.abs(M.sum))
        if (fast && (back || (M.i1 - M.i0 + 1) / fps <= 0.12)) {
          bounce = true; slideAxis = axis
          // offset relative to the settled camera path, 0 at the end of the window
          const P = axis === 'y' ? Y : X, vs = axis === 'y' ? fy.b : fx.b
          const r: number[] = []
          for (let i = 0; i <= wEnd; i++) r.push(P[i] - P[wEnd] - vs * (i - wEnd))
          const keys = r.map((v, i) => ({ t: +((ka + i) * F).toFixed(4), v: +v.toFixed(1) }))
          // the push often starts on the last frame of the previous shot: its jump against the
          // frame before it (that shot's own camera removed)
          // (an Offset wraps the picture around: a circular shift, found on the column / row
          // profiles, any distance; the registration only searches a quarter of the frame)
          const kp = ka - 1, mp = pm[kp], mq = pm[kp - 1]
          if (kp - 1 > boundsK[si - 1] && mp && mq) {
            const n = axis === 'y' ? H : W
            const prof = (l: Uint8Array) => { const c = new Float64Array(n); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) c[axis === 'y' ? y : x] += l[y * W + x]; const m = c.reduce((q, v) => q + v, 0) / n; return c.map(v => v - m) }
            const A0 = prof(frames[kp - 1].lum), B0 = prof(frames[kp].lum)
            let bs = 0, be = Infinity
            for (let sh = -Math.floor(n / 2); sh < Math.ceil(n / 2); sh++) {
              let e = 0
              for (let i = 0; i < n; i++) e += Math.abs(B0[i] - A0[(((i - sh) % n) + n) % n])
              if (e < be) { be = e; bs = sh }
            }
            const vq = (axis === 'y' ? -mq.dy : mq.dx)
            const v = ((axis === 'y' ? -bs : bs) - vq) * toComp
            if (Math.abs(v) > 0.04 * side && Math.sign(v) !== Math.sign(r[0] || v)) keys.unshift({ t: +(kp * F).toFixed(4), v: +v.toFixed(1) })
          }
          if (axis === 'y') offY = keys; else offX = keys
        }
      }
    }
    // inside a slide the registration follows the shift and the smear, not the camera:
    // the camera holds still through the transition (the editor's nulls only zoom / rotate there)
    if (si > 0 && (bounce || dirAxis)) {
      let wT = wEnd
      if (!bounce) {
        const rg = shotRefG(ka + Math.min(len - 1, Math.max(4, Math.round(fps * 0.25))), kb)
        wT = 0
        while (wT < Math.min(wEnd, len - 1) && Math.min(frames[ka + wT].gx / rg.gx, frames[ka + wT].gy / rg.gy) < 0.7) wT++
      }
      for (const P of [X, Y]) {
        for (let i = 0; i <= wT && i < P.length; i++) P[i] = P[Math.min(wT, P.length - 1)]
        const p0 = P[0]
        for (let i = 0; i < P.length; i++) P[i] -= p0
      }
    }
    // ---- what an editor can have keyed ----
    // footage that moves by itself (3D game cameras, characters turning, kaleidoscopes) leaves most
    // pairs unexplained: what the registration followed is the content, not the editor's null.
    // Keep only a gentle, smooth zoom there. Elsewhere editors rotate a few degrees and pan inside
    // the layer's overscan: a bigger measured rotation / pan is the content's own motion.
    const reliable = trustN === 0 || trustSum / trustN >= 0.75
    {
      const rad = Math.max(2, Math.round(fps * 0.2))
      const smo = (arr: number[]) => arr.map((_, i) => { let s = 0, n = 0; for (let j = Math.max(0, i - rad); j <= Math.min(arr.length - 1, i + rad); j++) { s += arr[j]; n++ } return s / n })
      if (!reliable) {
        const ls0 = smo(S.map(v => Math.log(v)))
        for (let i = 0; i < S.length; i++) { X[i] = 0; Y[i] = 0; Rd[i] = 0; S[i] = Math.exp(Math.max(-0.22, Math.min(0.22, ls0[i] - ls0[0]))) }
      } else {
        const rMax = Math.max(...Rd.map(Math.abs))
        if (rMax > 8) for (let i = 0; i < Rd.length; i++) Rd[i] *= 8 / rMax
        const lx = smo(X), ly = smo(Y)
        if (Math.max(...lx.map(Math.abs)) > 0.3 * compW || Math.max(...ly.map(Math.abs)) > 0.3 * compH) {
          // keep the shake (fast part), drop the drift
          for (let i = 0; i < X.length; i++) { X[i] -= lx[i] - lx[0]; Y[i] -= ly[i] - ly[0] }
        }
      }
    }
    // ---- camera summary ----
    const sm = (arr: number[], rad: number) => arr.map((_, i) => { let s = 0, n = 0; for (let j = Math.max(0, i - rad); j <= Math.min(arr.length - 1, i + rad); j++) { s += arr[j]; n++ } return s / n })
    const win = Math.max(2, Math.round(fps * 0.12))
    const sx = sm(X, win), sy = sm(Y, win)
    let hf = 0
    for (let i = 0; i < X.length; i++) hf += (X[i] - sx[i]) ** 2 + (Y[i] - sy[i]) ** 2
    const shake = Math.sqrt(hf / Math.max(1, X.length))
    // a shake oscillates through the shot (many direction changes of the HF part), an eased move does not
    let osc = 0, last = 0
    for (let i = 1; i < X.length; i++) {
      const hx = X[i] - sx[i], hy = Y[i] - sy[i]
      const v = Math.abs(hx) > Math.abs(hy) ? hx : hy
      if (Math.abs(v) < 1.2) continue
      const sg = Math.sign(v); if (last && sg !== last) osc++; last = sg
    }
    const travel = Math.hypot(sx[sx.length - 1] - sx[0], sy[sy.length - 1] - sy[0])
    let peak = 0
    for (let i = 1; i < X.length; i++) {
      const v = Math.hypot(X[i] - X[i - 1], Y[i] - Y[i - 1]) + Math.abs(S[i] - S[i - 1]) * compW * 0.5 + Math.abs(Rd[i] - Rd[i - 1]) * Math.PI / 180 * compW * 0.5
      peak = Math.max(peak, v)
    }
    const shakeOn = shake > 1.5 && osc >= Math.max(4, Math.round(len / fps * 6))
    camera.push({ t: X.map((_, i) => +(i * F).toFixed(4)), x: X, y: Y, scale: S, rot: Rd, shake: +shake.toFixed(2), travel: +travel.toFixed(1), zoom: +(S[S.length - 1] - 1).toFixed(3), peakSpeed: +peak.toFixed(1), shakeOn })
    // ---- exposure + blur after the cut ----
    // framing changes with the zoom (a shot that starts zoomed in is softer and has other
    // tones): model luma and sharpness as a function of the measured scale on the calm part
    // of the shot, then what the model cannot explain right after the cut is the transition
    // a dissolve already is the transition of this cut
    const dissolveCut = transitions.some(x => x.type === 'dissolve' && x.cut !== null && Math.abs(x.cut - ka * F) < 1.5 * F)
    // the edit ends into black: the last frames before it flash (brighter + smeared)
    const blackShot = median(luma.slice(ka, kb)) < 0.02
    if (si > 0 && blackShot && ka >= 8) {
      const refS = median(sharp.slice(Math.max(0, ka - 14), ka - 4))
      let k0 = ka
      while (k0 - 1 > ka - Math.round(fps * 0.3) && sharp[k0 - 1] < 0.2 * refS) k0--
      if (k0 < ka) {
        const exposure: CurveKey[] = [], blur: CurveKey[] = []
        for (let k = k0; k < ka; k++) {
          exposure.push({ t: +(k * F).toFixed(4), v: +expStops(frames[k0 - 1], fLum(frames[k])).toFixed(2) })
          blur.push({ t: +(k * F).toFixed(4), v: blurPx(sharp[k] / Math.max(1e-9, refS)) })
        }
        transitions.push({ type: 'flash', start: +(k0 * F).toFixed(3), peak: +(k0 * F).toFixed(3), end: +((ka - 1) * F).toFixed(3), cut: +(ka * F).toFixed(3), exposure, blur, blurAngle: -1 })
      }
    }
    if (si > 0 && !pulseOnCut && !dissolveCut && !blackShot) {
      const calm: number[] = []
      for (let i = Math.max(4, Math.round(fps * 0.12)); i < len; i++) if (!inPulse[ka + i] && !inDissolve(ka + i)) calm.push(i)
      if (calm.length < 3) for (let i = Math.max(0, len - 3); i < len; i++) calm.push(i)
      const lsS = calm.map(i => Math.log(S[i]))
      // fitted on (almost) one scale the slope is noise (it once read a +1.8 stop "flash"
      // out of a 0.1 % zoom): then the shot's level is a constant
      const flatS = Math.max(...lsS) - Math.min(...lsS) < 0.03
      const fitS = (ys: number[]) => flatS ? { a: ys.reduce((q, v) => q + v, 0) / ys.length, b: 0 } : linFit(lsS, ys)
      const fl = fitS(calm.map(i => Math.log(lin(luma[ka + i]))))
      const refF = frames[ka + calm[Math.floor(calm.length / 2)]], refLum = refF.lum, refClip = clipFrac(refLum)
      const fsx = fitS(calm.map(i => Math.log(frames[ka + i].gx + 1e-9))), fsy = fitS(calm.map(i => Math.log(frames[ka + i].gy + 1e-9)))
      // only trust the scale model inside the range of scales it was fitted on (±25 %)
      const clampS = (i: number) => { const v = Math.log(S[i]); const lo = Math.min(...lsS), hi = Math.max(...lsS); return Math.max(lo - 0.25, Math.min(hi + 0.25, v)) }
      const exp: CurveKey[] = [], blr: CurveKey[] = []
      let e0 = 0, minB = 1, angV = 0, angH = 0, angN = 0
      // the last frame of the previous shot belongs to the transition when it is brighter / blurrier than its own past
      const kp = ka - 1
      let preE = 0, preEk = 0, preB = 1
      if (kp >= 3 && boundsK[si - 1] <= kp - 3) {
        // a flash can ramp up over a few frames before the cut: walk back while each frame is
        // clearly brighter than the one before it, and measure against the frames before that
        const rise = (j: number) => (Math.log(lin(luma[j])) - Math.log(lin(luma[j - 1]))) / Math.LN2
        let j0 = kp
        const minJ = Math.max(boundsK[si - 1] + 3, kp - Math.round(fps * 0.3))
        if (rise(kp) > 0) while (j0 - 1 >= minJ && rise(j0 - 1) > 0.15) j0--
        const ref = j0 < kp ? [j0 - 2, j0 - 1] : [kp - 3, kp - 2]
        // detection on the mean-luma ratio (calibrated on real edits); the key on the simulation
        // (a bright frame whose whites clip reads any change as many stops)
        const lr = Math.log(lin(ref.reduce((q, j) => q + luma[j], 0) / ref.length))
        preE = (Math.log(lin(luma[kp])) - lr) / Math.LN2
        preEk = expStops(frames[ref[0]], fLum(frames[kp]))
        const bx = frames[kp].gx / Math.max(1e-9, (frames[ref[0]].gx + frames[ref[1]].gx) / 2)
        const by = frames[kp].gy / Math.max(1e-9, (frames[ref[0]].gy + frames[ref[1]].gy) / 2)
        // whites clipped by a flash lose their detail without any blur
        const unclipP = (1 - clipFrac(frames[kp].lum)) / Math.max(0.05, 1 - clipFrac(frames[ref[0]].lum))
        preB = unclipP < 0.15 ? 1 : Math.min(1, Math.min(bx, by) / unclipP)
        preEk -= blurClip(frames[ref[0]].lum, fLum(frames[kp]), preB, preEk)
        for (let j = j0; j < kp; j++) {
          if ((Math.log(lin(luma[j])) - lr) / Math.LN2 > 0.15) exp.push({ t: +(j * F).toFixed(4), v: +expStops(frames[ref[0]], fLum(frames[j])).toFixed(2) })
        }
        if (preE > 0.15) exp.push({ t: +(kp * F).toFixed(4), v: +preEk.toFixed(2) })
        if (preB < 0.5) blr.push({ t: +(kp * F).toFixed(4), v: preB })
      }
      for (let i = 0; i <= Math.min(wEnd, len - 1); i++) {
        const k = ka + i, ls0 = clampS(i)
        const bx = Math.exp(Math.log(frames[k].gx + 1e-9) - (fsx.a + fsx.b * ls0)), by = Math.exp(Math.log(frames[k].gy + 1e-9) - (fsy.a + fsy.b * ls0))
        // (a frame burnt (almost) fully white shows no detail to judge a blur by)
        const unclip = (1 - clipFrac(frames[k].lum)) / Math.max(0.05, 1 - refClip)
        const b = unclip < 0.15 ? 1 : Math.min(1, Math.min(bx, by) / unclip)
        // the shot's own level at this zoom, then the exposure from it on a calm frame's pixels
        const tl = fLum(frames[k])
        let e = expStops(refF, tl) - expStops(refF, Math.exp((fl.a + fl.b * ls0) / 2.2))
        e -= blurClip(refLum, tl, b, e)
        exp.push({ t: +(k * F).toFixed(4), v: +e.toFixed(2) })
        const eR = (Math.log(lin(luma[k])) - (fl.a + fl.b * ls0)) / Math.LN2
        blr.push({ t: +(k * F).toFixed(4), v: b })
        if (i === 0) e0 = eR
        minB = Math.min(minB, b)
        if (b < 0.6) { angV += by < bx * 0.6 ? 1 : 0; angH += bx < by * 0.6 ? 1 : 0; angN++ }
      }
      // a flash: clearly brighter on the cut than the shot explains, fading out
      const hasExp = Math.max(e0, preE) > 0.4
      // a transition blur: very soft on the cut (motion blur of the camera alone stays above ~0.3)
      const hasBlur = Math.min(minB, preB) < 0.25
      // a slide too small to measure still smears along its axis (with a flash, usually)
      const dirSlide = !!dirAxis && (hasBlur || hasExp)
      if (bounce || dirSlide || hasExp || (hasBlur && preB < 0.5)) {
        let blurKeys = hasBlur ? trimTail(blr.map(k => ({ t: k.t, v: blurPx(k.v) })), 0.5) : undefined
        // the kind of flash, from its strongest frame: white added on top → a white solid in Add
        let white: CurveKey[] | undefined
        if (hasExp && !bounce && !dirSlide) {
          // every frame of it votes (a frame burnt fully white fits both)
          const fits = exp.map(q => { const k = Math.round(q.t / F); return { t: q.t, v: q.v, m: flashModel(k < ka ? frames[Math.max(0, ka - 3)].lum : refLum, frames[k].lum) } })
          let ae = 0, me = 0
          for (const f of fits) if (f.v > 0.3) { ae += f.m.addErr; me += f.m.mulErr }
          if (me > 1 && ae < 0.6 * me) white = trimTail(fits.map(f => ({ t: f.t, v: +f.m.add.toFixed(3) })), 0.02)
        }
        const expKeys = (hasExp || bounce) && !white ? settleTail(exp, 0.15) : undefined
        // under a strong white nothing tells a blur apart
        if (white && blurKeys) {
          const wAt = (t: number) => white!.find(q => Math.abs(q.t - t) < F / 2)?.v ?? 0
          for (const q of blurKeys) if (wAt(q.t) > 0.25) q.v = 0
          if (blurKeys.every(q => q.v < 0.5)) blurKeys = undefined
        }
        const all = [...(offX.length ? offX : offY), ...(expKeys || []), ...(white || []), ...(blurKeys || [])].map(k => k.t)
        const tStart = Math.min(...all, ka * F), tEnd = Math.max(...all, ka * F)
        const axis = slideAxis ?? dirAxis ?? undefined
        // a measured slide smears along its axis unless the softening is clearly even
        const slideAng = bounce && slideAxis && (slideAxis === 'x' ? dirAn < -0.15 : dirAn > 0.15) ? (slideAxis === 'x' ? 0 : 90) : null
        const ang = dirAxis === 'x' ? 0 : dirAxis === 'y' ? 90 : slideAng ?? (angN && angV / angN > 0.6 ? 90 : angN && angH / angN > 0.6 ? 0 : -1)
        transitions.push({
          type: bounce || dirSlide ? 'slide_bounce' : hasExp ? 'flash' : 'blur', ...(axis && (bounce || dirSlide) ? { axis } : {}),
          start: +tStart.toFixed(3), peak: +(ka * F).toFixed(3), end: +tEnd.toFixed(3), cut: +(ka * F).toFixed(3),
          ...(offX.length ? { offsetX: offX } : {}), ...(offY.length ? { offsetY: offY } : {}),
          ...(expKeys ? { exposure: expKeys } : {}),
          ...(white ? { white } : {}),
          ...(blurKeys ? { blur: blurKeys, blurAngle: ang } : {}),
        })
      }
    }
    // ---- speed ramp: content motion through the shot (camera removed) ----
    // The residual of the similarity fit mixes content motion with resampling / motion-blur
    // error that grows with the camera speed, so the content level is read where the
    // camera is (almost) still and the ramp only when the content clearly moves.
    const vs: number[] = [], ts: number[] = [], still: number[] = []
    const skip = si > 0 ? Math.min(len - 2, Math.round(fps * 0.25)) : 1
    const tail = Math.round(fps * 0.15)
    const diag = Math.hypot(W, H) / 2
    for (let k = ka + skip; k < kb - tail; k++) {
      const m = pm[k]; if (!m || inPulse[k]) continue
      const g = Math.sqrt(sharp[k] + 1e-9)
      const v = m.err / g
      const cam = Math.hypot(m.dx, m.dy) + Math.abs(m.ds - 1) * diag + Math.abs(m.dr) * diag
      vs.push(v); ts.push(k - ka)
      if (cam < 0.35) still.push(v)
    }
    if (vs.length >= Math.max(6, fps * 0.3)) {
      const med = (a: number[]) => { const q = [...a].sort((x, y) => x - y); return q[Math.floor(q.length / 2)] }
      // the calmest stretch of the shot (max over 3 frames so anime held on 2s/3s doesn't
      // read as frozen), per 30 fps frame so the threshold doesn't depend on the frame rate.
      // Footage played many times slower than shot (960 fps → 30) stays under ~0.25; a calm
      // shot at normal speed can read the same, and slowing it down is harmless there.
      let level = Infinity
      for (let i = 0; i + 2 < vs.length; i++) level = Math.min(level, Math.max(vs[i], vs[i + 1], vs[i + 2]))
      if (!Number.isFinite(level)) level = med(vs)
      level *= fps / 30
      const frozen = level < 0.25
      const mean = vs.reduce((s, v) => s + v, 0) / vs.length
      const nb = 6, curve: number[] = []
      for (let q = 0; q < nb; q++) { const lo = Math.floor(vs.length * q / nb), hi = Math.floor(vs.length * (q + 1) / nb); const seg = vs.slice(lo, Math.max(lo + 1, hi)); curve.push(+(seg.reduce((s, v) => s + v, 0) / seg.length / Math.max(1e-6, mean)).toFixed(2)) }
      let ratio: number | null = null, conf = 0
      if (!frozen && still.length >= vs.length * 0.6) {
        const f = linFit(ts, vs)
        const v0 = f.a + f.b * ts[0], v1 = f.a + f.b * ts[ts.length - 1]
        const resid = Math.sqrt(vs.reduce((s, v, i) => s + (v - (f.a + f.b * ts[i])) ** 2, 0) / vs.length)
        ratio = +Math.max(0.1, Math.min(3, v1 / Math.max(1e-6, v0))).toFixed(2)
        conf = +Math.max(0, 1 - resid / Math.max(1e-6, mean)).toFixed(2)
      }
      speed.push({ ratio, conf, curve, level: +level.toFixed(3), frozen })
    } else speed.push(null)
  }
  transitions.sort((x, y) => x.start - y.start)
  for (let i = flashes.length - 1; i >= 0; i--) if (transitions.some(x => flashes[i] >= x.start - 2 * F && flashes[i] <= x.end + 2 * F)) flashes.splice(i, 1)
  // ---------------- text overlays ----------------
  // (a dissolve's "cut" is a blend of two frames that barely differ: every pixel looks steady there)
  const hardCuts = cutsK.filter(k => !transitions.some(x => x.type === 'dissolve' && x.cut !== null && Math.abs(x.cut - k * F) < 1.5 * F))
  const texts = findOverlays(frames, W, H, hardCuts, fps)
  for (const o of findAppearing(frames, W, H, cutsK, fps)) if (!texts.some(t => t.start < o.end && o.start < t.end)) texts.push(o)
  texts.sort((a, b) => a.start - b.start)
  onProgress(1)
  return { fps, cuts, flashes, bounds: boundsK.map(k => +(k * F).toFixed(3)), camera, transitions, texts, speed, luma }
}

/** Glow of an overlay: the ring around its bright pixels is brighter than further out. */
function overlayGlow(L: Uint8Array, idx: number[], W: number, H: number, x0: number, y0: number, x1: number, y1: number): number {
  const isTxt = new Uint8Array(W * H); for (const p of idx) if (L[p] > 170) isTxt[p] = 1
  let ring = 0, rn = 0, far = 0, fn = 0
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const p = y * W + x; if (isTxt[p]) continue
    let d = 9; for (let yy = Math.max(0, y - 3); yy <= Math.min(H - 1, y + 3); yy++) for (let xx = Math.max(0, x - 3); xx <= Math.min(W - 1, x + 3); xx++) if (isTxt[yy * W + xx]) d = Math.min(d, Math.max(Math.abs(xx - x), Math.abs(yy - y)))
    if (d <= 1) { ring += L[p]; rn++ } else if (d >= 3) { far += L[p]; fn++ }
  }
  return rn && fn ? Math.max(0, (ring / rn - far / fn) / 255) : 0
}

/**
 * Titles that pop in in the middle of a shot (no cut to see them across): between two frames
 * a compact patch of the picture turns bright — light letters — while the rest stays put, and
 * that patch then stays the same.
 */
function findAppearing(frames: FrameFeat[], W: number, H: number, cutsK: number[], fps: number): TextOverlay[] {
  const out: TextOverlay[] = []
  const N = frames.length, A = W * H
  const bounds = [0, ...cutsK, N]
  const minLen = Math.max(4, Math.round(fps * 0.3))
  for (let si = 0; si < bounds.length - 1; si++) {
    const ka = bounds[si], kb = bounds[si + 1]
    for (let k = ka + 3; k < kb - minLen; k++) {
      const P = frames[k - 2].lum, C = frames[k].lum
      const up = new Uint8Array(A)
      let nUp = 0, nAny = 0
      for (let p = 0; p < A; p++) { const d = C[p] - P[p]; if (Math.abs(d) > 30) { nAny++; if (d > 0) { up[p] = 1; nUp++ } } }
      // (a drop shadow darkens around the letters)
      if (nUp < 0.004 * A || nUp < 0.5 * nAny) continue
      let x0 = W, x1 = -1, y0 = H, y1 = -1
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (up[y * W + x]) {
        let c = 0; for (let yy = Math.max(0, y - 2); yy <= Math.min(H - 1, y + 2); yy++) for (let xx = Math.max(0, x - 2); xx <= Math.min(W - 1, x + 2); xx++) c += up[yy * W + xx]
        if (c < 4) continue
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
      }
      if (x1 < x0) continue
      x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(W - 1, x1 + 1); y1 = Math.min(H - 1, y1 + 1)
      const boxA = (x1 - x0 + 1) * (y1 - y0 + 1)
      if (boxA > 0.3 * A) continue
      // the rest of the picture did not change (a flash / a move changes everything)
      let outside = 0, idx: number[] = [], br = 0
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const p = y * W + x, inBox = x >= x0 && x <= x1 && y >= y0 && y <= y1
        const near = x >= x0 - 3 && x <= x1 + 3 && y >= y0 - 3 && y <= y1 + 3 // shadow / glow spill
        if (!near) { if (Math.abs(C[p] - P[p]) > 30) outside++ } else if (inBox && up[p]) { idx.push(p); br += C[p] }
      }
      if (outside > 0.002 * A || idx.length < 0.06 * boxA) continue
      const bright = br / idx.length / 255
      if (bright < 0.7) continue
      // it stays: the patch keeps its look (glow flicker allowed) for a while
      const boxPx: number[] = []
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) boxPx.push(y * W + x)
      const same = (q: number) => { let e = 0; const L = frames[q].lum; for (const p of boxPx) e += Math.abs(L[p] - C[p]); return e / boxPx.length < 12 }
      let b = k
      while (b + 1 < kb && same(b + 1)) b++
      if (b - k + 1 < minLen) continue
      // first frame it shows (k-1 when it popped in between k-2 and k)
      const mean = (q: number) => { let m = 0; const L = frames[q].lum; for (const p of idx) m += L[p]; return m / idx.length }
      const a = mean(k - 1) - mean(k - 2) > 0.5 * (mean(k) - mean(k - 2)) ? k - 1 : k
      // the letters themselves (the box also holds their shadow / halo): rows and columns where
      // the bright ink crosses half its level, between pixels
      const isInk = new Uint8Array(A)
      for (const p of idx) if (C[p] >= 200 && C[p] - P[p] > 60) isInk[p] = 1
      const prof = (n: number, at: (i: number, j: number) => number, m: number) => {
        const r: number[] = []
        for (let i = 0; i < n; i++) { let v = 0; for (let j = 0; j < m; j++) v += at(i, j); r.push(v) }
        const top = [...r].sort((u, v) => v - u), lvl = top[Math.min(top.length - 1, Math.floor(top.length * 0.25))] * 0.5
        const f = r.findIndex(v => v >= lvl), l = r.length - 1 - [...r].reverse().findIndex(v => v >= lvl)
        if (f < 0 || lvl <= 0) return null
        const e0 = f > 0 ? f - (r[f] - lvl) / Math.max(1e-9, r[f] - r[f - 1]) : f - 0.5
        const e1 = l < r.length - 1 ? l + (r[l] - lvl) / Math.max(1e-9, r[l] - r[l + 1]) : l + 0.5
        return [e0 + 0.5, e1 + 0.5]
      }
      const ry = prof(y1 - y0 + 1, (i, j) => isInk[(y0 + i) * W + x0 + j] * C[(y0 + i) * W + x0 + j], x1 - x0 + 1)
      const rx = prof(x1 - x0 + 1, (i, j) => isInk[(y0 + j) * W + x0 + i] * C[(y0 + j) * W + x0 + i], y1 - y0 + 1)
      const ink: [number, number, number, number] | undefined = ry && rx ? [+((x0 + rx[0]) / W).toFixed(4), +((y0 + ry[0]) / H).toFixed(4), +((x0 + rx[1]) / W).toFixed(4), +((y0 + ry[1]) / H).toFixed(4)] : undefined
      // a glow lights up the picture right around the letters (a drop shadow darkens it, mostly
      // under them: the brighter part of the ring)
      const ring: number[] = []
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const p = y * W + x; if (isInk[p]) continue
        let nearInk = false
        for (let yy = Math.max(0, y - 2); yy <= Math.min(H - 1, y + 2) && !nearInk; yy++) for (let xx = Math.max(0, x - 2); xx <= Math.min(W - 1, x + 2); xx++) if (isInk[yy * W + xx]) { nearInk = true; break }
        if (nearInk) ring.push(C[p] - P[p])
      }
      ring.sort((u, v) => u - v)
      const halo = ring.length ? Math.max(0, ring[Math.floor(ring.length * 0.75)] / 255) : 0
      out.push({ start: +(a / fps).toFixed(3), end: +((b + 1) / fps).toFixed(3), box: [+(x0 / W).toFixed(3), +(y0 / H).toFixed(3), +((x1 + 1) / W).toFixed(3), +((y1 + 1) / H).toFixed(3)], ...(ink ? { ink } : {}), glow: +Math.max(overlayGlow(C, idx, W, H, x0, y0, x1, y1), halo).toFixed(3), bright: +bright.toFixed(2) })
      k = b
    }
  }
  return out
}

/** The curve ends where it has settled near 0 for good (what stays is the shot's own level, not the flash). */
function settleTail(keys: CurveKey[], eps: number): CurveKey[] {
  let e = keys.length
  while (e > 1 && Math.abs(keys[e - 1].v) < eps) e--
  return e < keys.length ? [...keys.slice(0, e), { t: keys[e].t, v: 0 }] : keys
}
function trimTail(keys: CurveKey[], eps: number): CurveKey[] {
  let e = keys.length
  while (e > 2 && Math.abs(keys[e - 1].v) < eps && Math.abs(keys[e - 2].v) < eps) e--
  return keys.slice(0, e)
}

/**
 * Overlays (titles, lyrics) stay identical while the picture under them cuts. Pixels that
 * do not change across a cut and carry edges are overlay candidates; a region seen on two
 * cuts or more is followed frame by frame to get its exact time range.
 */
function findOverlays(frames: FrameFeat[], W: number, H: number, cutsK: number[], fps: number): TextOverlay[] {
  const out: TextOverlay[] = []
  if (cutsK.length < 2) return out
  const stableAt = (k: number): Uint8Array => {
    const a = frames[k - 1].lum, b = frames[k].lum, m = new Uint8Array(W * H)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x
      const g = Math.abs(b[i + 1] - b[i - 1]) + Math.abs(b[i + W] - b[i - W])
      if (Math.abs(a[i] - b[i]) <= 10 && g > 40) m[i] = 1
    }
    return m
  }
  const masks = cutsK.filter(k => k >= 1 && k < frames.length).map(k => ({ k, m: stableAt(k) }))
  const used = new Uint8Array(masks.length)
  for (let i = 0; i < masks.length - 1; i++) {
    if (used[i]) continue
    // pixels stable on this cut and the next one
    const both = new Uint8Array(W * H)
    let n = 0
    for (let p = 0; p < W * H; p++) if (masks[i].m[p] && masks[i + 1].m[p]) { both[p] = 1; n++ }
    if (n < 10) continue
    // bounding box of the biggest cluster (rows / columns with enough hits)
    let x0 = W, x1 = -1, y0 = H, y1 = -1
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (both[y * W + x]) {
      let c = 0; for (let yy = Math.max(0, y - 2); yy <= Math.min(H - 1, y + 2); yy++) for (let xx = Math.max(0, x - 2); xx <= Math.min(W - 1, x + 2); xx++) c += both[yy * W + xx]
      if (c < 3) continue
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
    }
    if (x1 < x0 || y1 < y0) continue
    x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(W - 1, x1 + 1); y1 = Math.min(H - 1, y1 + 1)
    const k0 = masks[i].k
    // template: the overlay pixels at that cut
    const tpl: number[] = [], idx: number[] = []
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const p = y * W + x; if (both[p]) { idx.push(p); tpl.push(frames[k0].lum[p]) } }
    // presence: the bright core of the overlay (text fill) stays bright and stands out of
    // the pixels around it. Text effects (wave, glow flicker) move edges by a pixel, so the
    // core is tested instead of matching every edge pixel.
    const L0 = frames[k0].lum
    const core = idx.filter(p => L0[p] > 175)
    const rest: number[] = []
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const p = y * W + x; if (!both[p] && L0[p] < 150) rest.push(p) }
    const tplErr = (k: number) => { let e = 0; const L = frames[k].lum; for (let j = 0; j < idx.length; j++) e += Math.abs(L[idx[j]] - tpl[j]); return e / idx.length }
    const present = (k: number) => {
      const L = frames[k].lum
      if (core.length < 8) return tplErr(k) < 14
      let hit = 0, cm = 0
      for (const p of core) { if (L[p] > 150) hit++; cm += L[p] }
      cm /= core.length
      let rm = 0; for (const p of rest) rm += L[p]; rm = rest.length ? rm / rest.length : 0
      return hit / core.length > 0.75 && (rest.length < 8 || cm - rm > 25)
    }
    // walk out from the cut; a couple of missed frames (a flash, a fast slide) don't end it
    const gap = Math.max(2, Math.round(fps * 0.1))
    let a = k0, b = k0
    for (let k = k0 - 1, miss = 0; k >= 0 && miss <= gap; k--) { if (present(k)) { a = k; miss = 0 } else miss++ }
    for (let k = k0 + 1, miss = 0; k < frames.length && miss <= gap; k++) { if (present(k)) { b = k; miss = 0 } else miss++ }
    if ((b - a + 1) / fps < 0.4) continue
    // a box over a third of the frame is a frame / border / collage, not a title
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 0.35 * W * H) continue
    // the overlay stayed across these cuts
    for (let j = i; j < masks.length; j++) if (masks[j].k <= b + 1) used[j] = 1
    // glow: the ring around bright overlay pixels is brighter than further out
    let ring = 0, rn = 0, far = 0, fn = 0, br = 0
    const L = frames[k0].lum
    const isTxt = new Uint8Array(W * H); for (const p of idx) if (L[p] > 170) isTxt[p] = 1
    for (const p of idx) br += L[p]
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = y * W + x; if (isTxt[p]) continue
      let d = 9; for (let yy = Math.max(0, y - 3); yy <= Math.min(H - 1, y + 3); yy++) for (let xx = Math.max(0, x - 3); xx <= Math.min(W - 1, x + 3); xx++) if (isTxt[yy * W + xx]) d = Math.min(d, Math.max(Math.abs(xx - x), Math.abs(yy - y)))
      if (d <= 1) { ring += L[p]; rn++ } else if (d >= 3) { far += L[p]; fn++ }
    }
    const glow = rn && fn ? Math.max(0, (ring / rn - far / fn) / 255) : 0
    // titles / signatures are light letters; a dark steady blob is part of the picture
    const bright = br / Math.max(1, idx.length) / 255
    if (bright < 0.35) continue
    const prev = out[out.length - 1]
    const bx: [number, number, number, number] = [x0 / W, y0 / H, (x1 + 1) / W, (y1 + 1) / H]
    if (prev) {
      const ix = Math.max(0, Math.min(prev.box[2], bx[2]) - Math.max(prev.box[0], bx[0])), iy = Math.max(0, Math.min(prev.box[3], bx[3]) - Math.max(prev.box[1], bx[1]))
      const ar = (q: number[]) => (q[2] - q[0]) * (q[3] - q[1])
      const iou = ix * iy / Math.max(1e-6, ar(prev.box) + ar(bx) - ix * iy)
      if (iou > 0.5 && a / fps <= prev.end + 0.5) { prev.end = Math.max(prev.end, +((b + 1) / fps).toFixed(3)); prev.start = Math.min(prev.start, +(a / fps).toFixed(3)); prev.glow = Math.max(prev.glow, +glow.toFixed(3)); continue }
    }
    out.push({ start: +(a / fps).toFixed(3), end: +((b + 1) / fps).toFixed(3), box: [+(x0 / W).toFixed(3), +(y0 / H).toFixed(3), +((x1 + 1) / W).toFixed(3), +((y1 + 1) / H).toFixed(3)], glow: +glow.toFixed(3), bright: +bright.toFixed(2) })
  }
  return out
}
