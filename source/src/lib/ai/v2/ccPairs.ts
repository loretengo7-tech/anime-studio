/**
 * Copy CC from matched frame pairs.
 *
 * The reference edit shows anime scenes WITH the editor's CC. If the same scene WITHOUT the CC is
 * found (in the user's own clips, or online through trace.moe — the anime scene search engine),
 * the difference between the two images is only the CC, so it can be measured exactly instead of
 * guessed from different scenes:
 *   1. a few frames of the edit (different scenes, no fades / flashes)
 *   2. the same frame in the user's clips (crop / zoom tolerant, colour-blind shape match),
 *      else trace.moe (returns the original frame of that episode)
 *   3. align each pair (scale + position), keep flat pixels (edges / text / glow are outliers)
 *   4. fit saturation + one curve per channel (the "Copy CC (Color Match)" effect)
 */
import type { AssetMeta, EffectInstance as Effect } from '@/lib/engine/types'
import { uid } from '@/lib/engine/types'
import { defaultParams } from '@/lib/engine/effects'

type Progress = (phase: string, p: number) => void
interface Img { w: number; h: number; rgb: Float32Array; g: Float32Array }
export interface PairSource { kind: 'clip' | 'trace'; label: string; score: number; edge?: number; err?: number }
export interface CCPairResult { effect: Effect | null; pairs: PairSource[]; rejected?: PairSource[]; notes: string[]; error?: number; errorBefore?: number }

const srcOf = (a: AssetMeta) => a.proxyUrl || a.url
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

// ------------------------------------------------------------------ media helpers
function openVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((res, rej) => {
    const v = document.createElement('video')
    v.muted = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.playsInline = true
    v.onloadeddata = () => res(v)
    v.onerror = () => rej(new Error('video'))
    v.src = url
  })
}
function seekTo(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise(resolve => {
    let done = false
    const fin = () => { if (done) return; done = true; clearTimeout(cap); v.removeEventListener('seeked', fin); resolve() }
    v.addEventListener('seeked', fin)
    const cap = setTimeout(fin, 2500)
    try { v.currentTime = Math.max(0, Math.min((v.duration || t) - 0.02, t)) } catch { fin() }
  })
}
function loadImg(url: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => res(im); im.onerror = () => rej(new Error('image')); im.src = url })
}
const cvs = document.createElement('canvas')
const cctx = cvs.getContext('2d', { willReadFrequently: true })!
/** draw a source into a w-wide image (height from its aspect) */
function grab(src: CanvasImageSource, sw: number, sh: number, w: number): Img {
  const h = Math.max(2, Math.round(w * sh / sw))
  cvs.width = w; cvs.height = h
  cctx.drawImage(src, 0, 0, w, h)
  const d = cctx.getImageData(0, 0, w, h).data
  const rgb = new Float32Array(w * h * 3), g = new Float32Array(w * h)
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    const r = d[j] / 255, gg = d[j + 1] / 255, b = d[j + 2] / 255
    rgb[i * 3] = r; rgb[i * 3 + 1] = gg; rgb[i * 3 + 2] = b
    g[i] = 0.2126 * r + 0.7152 * gg + 0.0722 * b
  }
  return { w, h, rgb, g }
}
function resize(im: Img, w: number): Img {
  const c = document.createElement('canvas'); c.width = im.w; c.height = im.h
  const x = c.getContext('2d')!
  const id = x.createImageData(im.w, im.h)
  for (let i = 0; i < im.w * im.h; i++) { id.data[i * 4] = im.rgb[i * 3] * 255; id.data[i * 4 + 1] = im.rgb[i * 3 + 1] * 255; id.data[i * 4 + 2] = im.rgb[i * 3 + 2] * 255; id.data[i * 4 + 3] = 255 }
  x.putImageData(id, 0, 0)
  return grab(c, im.w, im.h, w)
}
const meanLuma = (im: Img) => im.g.reduce((s, v) => s + v, 0) / im.g.length
/** crop black bars (letterbox / pillarbox) off an image */
function cropBars(im: Img): Img {
  const dark = (i: number) => im.rgb[i * 3] < 0.06 && im.rgb[i * 3 + 1] < 0.06 && im.rgb[i * 3 + 2] < 0.06
  const rowDark = (y: number) => { for (let x = 0; x < im.w; x++) if (!dark(y * im.w + x)) return false; return true }
  const colDark = (x: number, y0: number, y1: number) => { for (let y = y0; y <= y1; y++) if (!dark(y * im.w + x)) return false; return true }
  let y0 = 0, y1 = im.h - 1
  while (y0 < im.h * 0.3 && rowDark(y0)) y0++
  while (y1 > im.h * 0.7 && rowDark(y1)) y1--
  let x0 = 0, x1 = im.w - 1
  while (x0 < im.w * 0.3 && colDark(x0, y0, y1)) x0++
  while (x1 > im.w * 0.7 && colDark(x1, y0, y1)) x1--
  if (y0 === 0 && x0 === 0 && y1 === im.h - 1 && x1 === im.w - 1) return im
  const w = x1 - x0 + 1, h = y1 - y0 + 1
  const rgb = new Float32Array(w * h * 3), g = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = (y + y0) * im.w + x + x0, t = y * w + x
    rgb[t * 3] = im.rgb[s * 3]; rgb[t * 3 + 1] = im.rgb[s * 3 + 1]; rgb[t * 3 + 2] = im.rgb[s * 3 + 2]; g[t] = im.g[s]
  }
  return { w, h, rgb, g }
}

// ------------------------------------------------------------------ shape matching (colour-blind)
// Normalised cross-correlation of luma: a grade is (mostly) a monotonic tone change, so the
// SHAPE of the picture stays the same. The edit frame E is searched inside the original O at
// several zooms and positions (edits crop to vertical, zoom in, shake).
interface Fit { s: number; x: number; y: number; ncc: number } // E covers O[x .. x+s*E.w, y .. y+s*E.h] (O px)
function normalised(im: Img): { v: Float32Array; ok: boolean } {
  const n = im.g.length; let m = 0
  for (let i = 0; i < n; i++) m += im.g[i]
  m /= n
  let ss = 0; const v = new Float32Array(n)
  for (let i = 0; i < n; i++) { v[i] = im.g[i] - m; ss += v[i] * v[i] }
  const sd = Math.sqrt(ss / n)
  if (sd < 0.02) return { v, ok: false } // flat frame: nothing to match on
  for (let i = 0; i < n; i++) v[i] /= sd
  return { v, ok: true }
}
function sampleG(O: Img, x: number, y: number): number {
  const xi = clamp(Math.floor(x), 0, O.w - 2), yi = clamp(Math.floor(y), 0, O.h - 2)
  const fx = clamp(x - xi, 0, 1), fy = clamp(y - yi, 0, 1)
  const i = yi * O.w + xi
  return (O.g[i] * (1 - fx) + O.g[i + 1] * fx) * (1 - fy) + (O.g[i + O.w] * (1 - fx) + O.g[i + O.w + 1] * fx) * fy
}
function nccAt(E: Img, ev: Float32Array, O: Img, s: number, ox: number, oy: number): number {
  const n = E.w * E.h
  const o = new Float32Array(n); let m = 0
  for (let y = 0, i = 0; y < E.h; y++) for (let x = 0; x < E.w; x++, i++) { const v = sampleG(O, ox + (x + 0.5) * s - 0.5, oy + (y + 0.5) * s - 0.5); o[i] = v; m += v }
  m /= n
  let ss = 0, dot = 0
  for (let i = 0; i < n; i++) { const d = o[i] - m; ss += d * d; dot += d * ev[i] }
  return ss < 1e-6 ? -1 : dot / Math.sqrt(ss * n)
}
/** best placement of E inside O; `scales` = E-px → O-px factors */
function searchFit(E: Img, O: Img, scales: number[], step: number): Fit {
  const { v: ev, ok } = normalised(E)
  let best: Fit = { s: 1, x: 0, y: 0, ncc: -1 }
  if (!ok) return best
  for (const s of scales) {
    const rw = E.w * s, rh = E.h * s
    if (rw > O.w * 1.04 || rh > O.h * 1.04) continue
    for (let y = Math.min(0, O.h - rh); y <= Math.max(0, O.h - rh) + 1e-6; y += step)
      for (let x = Math.min(0, O.w - rw); x <= Math.max(0, O.w - rw) + 1e-6; x += step) {
        const c = nccAt(E, ev, O, s, x, y)
        if (c > best.ncc) best = { s, x, y, ncc: c }
      }
  }
  return best
}
/** coarse search over every zoom, then refine around the best */
function alignPair(E: Img, O: Img): Fit {
  // coarse: E ~24 px on its long side, O ~64 px wide
  const Ec = resize(E, E.w >= E.h ? 24 : Math.max(8, Math.round(24 * E.w / E.h)))
  const Oc = resize(O, 64)
  const full = Math.min(Oc.w / Ec.w, Oc.h / Ec.h) // E fills O as much as it can
  const scales: number[] = []
  for (let k = 0; k < 9; k++) scales.push(full * Math.pow(0.82, k)) // up to ~5× zoom-in
  // cover: a landscape original cropped to the edit's shape and zoomed past the frame edges
  scales.push(Math.max(Oc.w / Ec.w, Oc.h / Ec.h))
  const c = searchFit(Ec, Oc, scales, 1)
  if (c.ncc < 0.3) return c
  // refine: E 64 px, O at its own resolution
  const Ef = resize(E, E.w >= E.h ? 64 : Math.max(16, Math.round(64 * E.w / E.h)))
  const k = O.w / Oc.w, ke = Ec.w / Ef.w
  const s0 = c.s * k * ke, x0 = c.x * k, y0 = c.y * k
  const { v: ev } = normalised(Ef)
  let best: Fit = { s: s0, x: x0, y: y0, ncc: -1 }
  for (const ds of [0.94, 0.97, 1, 1.03, 1.06]) {
    const s = s0 * ds
    for (let dy = -2.5 * k; dy <= 2.5 * k; dy += Math.max(0.5, k / 2))
      for (let dx = -2.5 * k; dx <= 2.5 * k; dx += Math.max(0.5, k / 2)) {
        const cc = nccAt(Ef, ev, O, s, x0 + dx, y0 + dy)
        if (cc > best.ncc) best = { s, x: x0 + dx, y: y0 + dy, ncc: cc }
      }
  }
  // express in E's original pixels
  return { s: best.s * (Ef.w / E.w), x: best.x, y: best.y, ncc: best.ncc }
}

// ------------------------------------------------------------------ grade fitting
interface Px { o: [number, number, number]; e: [number, number, number] }
/** colour pairs of the aligned frames; edges, text and outliers left out */
/** edge agreement of an aligned pair: NCC of the gradient magnitudes (luma NCC alone is fooled by big flat areas) */
const EDGE_OK = 0.3, ERR_OK = 0.03 // calibrated on real vs wrong pairs
function edgeNcc(E: Img, O: Img, f: Fit): number {
  const n = E.w * E.h, o = new Float32Array(n)
  for (let y = 0, i = 0; y < E.h; y++) for (let x = 0; x < E.w; x++, i++) o[i] = sampleG(O, f.x + (x + 0.5) * f.s - 0.5, f.y + (y + 0.5) * f.s - 0.5)
  const grad = (g: Float32Array) => { const r = new Float32Array(n); for (let y = 1; y < E.h - 1; y++) for (let x = 1; x < E.w - 1; x++) { const i = y * E.w + x; r[i] = Math.abs(g[i + 1] - g[i - 1]) + Math.abs(g[i + E.w] - g[i - E.w]) } return r }
  const a = grad(E.g), b = grad(o)
  let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i] } ma /= n; mb /= n
  let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { const u = a[i] - ma, v = b[i] - mb; sab += u * v; saa += u * u; sbb += v * v }
  return saa > 1e-9 && sbb > 1e-9 ? sab / Math.sqrt(saa * sbb) : 0
}
function correspondences(E: Img, O: Img, f: Fit, out: Px[]) {
  const sampleRGB = (x: number, y: number, c: number) => {
    const xi = clamp(Math.floor(x), 0, O.w - 2), yi = clamp(Math.floor(y), 0, O.h - 2)
    const fx = clamp(x - xi, 0, 1), fy = clamp(y - yi, 0, 1)
    const i = (yi * O.w + xi) * 3 + c, r = O.w * 3
    return (O.rgb[i] * (1 - fx) + O.rgb[i + 3] * fx) * (1 - fy) + (O.rgb[i + r] * (1 - fx) + O.rgb[i + r + 3] * fx) * fy
  }
  for (let y = 1; y < E.h - 1; y++) for (let x = 1; x < E.w - 1; x++) {
    const i = y * E.w + x
    // flat areas only: a half-pixel misalignment on an edge mixes two colours
    const grad = Math.abs(E.g[i + 1] - E.g[i - 1]) + Math.abs(E.g[i + E.w] - E.g[i - E.w])
    if (grad > 0.06) continue
    const ox = f.x + (x + 0.5) * f.s - 0.5, oy = f.y + (y + 0.5) * f.s - 0.5
    if (ox < 1 || oy < 1 || ox > O.w - 2 || oy > O.h - 2) continue
    out.push({ o: [sampleRGB(ox, oy, 0), sampleRGB(ox, oy, 1), sampleRGB(ox, oy, 2)], e: [E.rgb[i * 3], E.rgb[i * 3 + 1], E.rgb[i * 3 + 2]] })
  }
}
const lumaOf = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
const satC = (c: number[], s: number) => { const l = lumaOf(c); return c.map(v => clamp(l + (v - l) * s, 0, 1)) }
const curveAt = (pts: number[], x: number) => { const t = clamp(x, 0, 1) * 8, i = Math.min(7, Math.floor(t)); return pts[i] + (pts[i + 1] - pts[i]) * (t - i) }
/** 9-knot piecewise-linear least squares of e = curve(o) for one channel (robust: 2 passes) */
function fitCurve(xs: number[], ys: number[]): number[] {
  const solve = (w: number[]) => {
    // normal equations of the tent basis (tridiagonal), with a light pull toward the identity
    const A = Array.from({ length: 9 }, () => new Array(9).fill(0)), b = new Array(9).fill(0)
    for (let n = 0; n < xs.length; n++) {
      if (!w[n]) continue
      const t = clamp(xs[n], 0, 1) * 8, i = Math.min(7, Math.floor(t)), f = t - i
      A[i][i] += w[n] * (1 - f) * (1 - f); A[i][i + 1] += w[n] * (1 - f) * f; A[i + 1][i] += w[n] * (1 - f) * f; A[i + 1][i + 1] += w[n] * f * f
      b[i] += w[n] * (1 - f) * ys[n]; b[i + 1] += w[n] * f * ys[n]
    }
    const tot = w.reduce((s, v) => s + v, 0) || 1
    const lam = tot * 0.002
    for (let k = 0; k < 9; k++) { A[k][k] += lam; b[k] += lam * (k / 8) }
    // smoothness between neighbouring knots
    const mu = tot * 0.004
    for (let k = 0; k < 8; k++) { A[k][k] += mu; A[k + 1][k + 1] += mu; A[k][k + 1] -= mu; A[k + 1][k] -= mu }
    // Gaussian elimination (9×9)
    for (let c = 0; c < 9; c++) {
      let p = c; for (let r = c + 1; r < 9; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
      ;[A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]]
      for (let r = c + 1; r < 9; r++) { const m = A[r][c] / A[c][c]; for (let k = c; k < 9; k++) A[r][k] -= m * A[c][k]; b[r] -= m * b[c] }
    }
    const x = new Array(9).fill(0)
    for (let r = 8; r >= 0; r--) { let s = b[r]; for (let k = r + 1; k < 9; k++) s -= A[r][k] * x[k]; x[r] = s / A[r][r] }
    return x
  }
  let w = xs.map(() => 1)
  let pts = solve(w)
  // drop the worst residuals (glow, text, sparks the editor added on top), fit again
  const res = xs.map((x, n) => Math.abs(curveAt(pts, x) - ys[n]))
  const cut = [...res].sort((a, b) => a - b)[Math.floor(res.length * 0.85)] ?? 1
  w = res.map(r => (r <= Math.max(0.03, cut) ? 1 : 0))
  pts = solve(w)
  for (let k = 0; k < 9; k++) pts[k] = clamp(pts[k], 0, 1)
  for (let k = 1; k < 9; k++) pts[k] = Math.max(pts[k], pts[k - 1]) // a CC never inverts tones
  return pts
}
function fitGrade(px: Px[]): { sat: number; curves: number[][]; err: number; errBefore: number } {
  const errOf = (sat: number, cv: number[][] | null) => {
    let e = 0
    for (const p of px) { const s = satC(p.o, sat); for (let c = 0; c < 3; c++) e += Math.abs((cv ? curveAt(cv[c], s[c]) : p.o[c]) - p.e[c]) }
    return e / (px.length * 3)
  }
  // a colour cast inflates the edit's chroma, so a ratio estimate is biased: search a wide grid instead
  let curves: number[][] = []
  const fitAt = (sat: number) => { const s = px.map(p => satC(p.o, sat)); curves = [0, 1, 2].map(c => fitCurve(s.map(v => v[c]), px.map(p => p.e[c]))); return { sat, curves, err: errOf(sat, curves) } }
  let best = fitAt(1)
  for (const s of [0.3, 0.45, 0.6, 0.75, 0.9, 1.15, 1.35, 1.6, 1.9]) { const r = fitAt(s); if (r.err < best.err) best = r }
  for (const d of [-0.08, -0.04, 0.04, 0.08]) { const r = fitAt(clamp(best.sat + d, 0.2, 2.5)); if (r.err < best.err) best = r }
  return { ...best, errBefore: errOf(1, null) }
}

// ------------------------------------------------------------------ the edit's frames
async function editFrames(ref: AssetMeta, count: number, onP: (p: number) => void): Promise<EFrame[]> {
  const v = await openVideo(srcOf(ref))
  const dur = ref.duration || v.duration || 1
  const out: EFrame[] = []
  const n = Math.max(count * 3, 12)
  let prev: Float32Array | null = null
  for (let i = 0; i < n && out.length < count * 2; i++) {
    const t = dur * (0.03 + 0.94 * (i + 0.5) / n)
    await seekTo(v, t)
    const im = cropBars(grab(v, v.videoWidth || 16, v.videoHeight || 9, 160))
    onP(i / n)
    const l = meanLuma(im)
    if (l < 0.07 || l > 0.9) continue // fades / flashes
    const { v: nv, ok } = normalised(resize(im, 24))
    if (!ok) continue
    if (prev && prev.length === nv.length) { let d = 0; for (let k = 0; k < nv.length; k++) d += nv[k] * prev[k]; if (d / nv.length > 0.8) continue } // same shot as the last one
    prev = nv
    // a sharper copy for trace.moe (it matches badly on upscaled thumbnails)
    out.push({ t, im, q: grab(v, v.videoWidth || 16, v.videoHeight || 9, 480) })
  }
  v.removeAttribute('src'); v.load()
  // spread over the edit
  if (out.length > count) { const step = out.length / count; return Array.from({ length: count }, (_, k) => out[Math.floor(k * step)]) }
  return out
}

// ------------------------------------------------------------------ originals: the user's clips
interface Cand { asset: AssetMeta; t: number; im: Img }
async function clipIndex(assets: AssetMeta[], onP: (p: number) => void, signal?: () => boolean): Promise<Cand[]> {
  const out: Cand[] = []
  for (let a = 0; a < assets.length; a++) {
    const asset = assets[a]
    try {
      if (asset.kind === 'image') { const im = await loadImg(srcOf(asset)); out.push({ asset, t: 0, im: cropBars(grab(im, im.naturalWidth, im.naturalHeight, 64)) }); continue }
      const v = await openVideo(srcOf(asset))
      const dur = asset.duration || v.duration || 1
      const n = clamp(Math.round(dur * 2), 4, 160) // 2 per second, at most 160 per clip
      for (let i = 0; i < n; i++) {
        if (signal?.()) break
        const t = (i + 0.5) * dur / n
        await seekTo(v, t)
        out.push({ asset, t, im: cropBars(grab(v, v.videoWidth || 16, v.videoHeight || 9, 64)) })
        if (i % 10 === 0) onP((a + i / n) / assets.length)
      }
      v.removeAttribute('src'); v.load()
    } catch { /* unreadable clip: skipped */ }
  }
  return out
}
async function clipFrameAt(asset: AssetMeta, t: number, w: number): Promise<Img | null> {
  try {
    if (asset.kind === 'image') { const im = await loadImg(srcOf(asset)); return cropBars(grab(im, im.naturalWidth, im.naturalHeight, w)) }
    const v = await openVideo(srcOf(asset))
    await seekTo(v, t)
    const im = cropBars(grab(v, v.videoWidth || 16, v.videoHeight || 9, w))
    v.removeAttribute('src'); v.load()
    return im
  } catch { return null }
}

// ------------------------------------------------------------------ originals: trace.moe
const TRACE = 'https://api.trace.moe'
let traceBlocked = 0 // quota / rate limit hit: don't hammer the service for 10 min
async function traceOriginal(Q: Img): Promise<{ im: Img; label: string; sim: number } | { err: string } | null> {
  if (Date.now() < traceBlocked) return { err: 'trace.moe: límite alcanzado' }
  // trace.moe indexes the original colours, a strong CC hides the scene from it:
  // neutralise the cast (per-channel 1–99% stretch) and give back some of the chroma before searching
  const n = Q.w * Q.h, lo = [0, 0, 0], hi = [1, 1, 1]
  for (let c = 0; c < 3; c++) {
    const h = new Uint32Array(256); for (let i = 0; i < n; i++) h[Math.min(255, Math.max(0, Math.round(Q.rgb[i * 3 + c] * 255)))]++
    let acc = 0, a = -1, b = 255
    for (let k = 0; k < 256; k++) { acc += h[k]; if (a < 0 && acc > n * 0.01) a = k; if (acc >= n * 0.99) { b = k; break } }
    if (b - a > 20) { lo[c] = a / 255; hi[c] = b / 255 }
  }
  const big = document.createElement('canvas'); big.width = Q.w; big.height = Q.h
  const x = big.getContext('2d')!; const id = x.createImageData(Q.w, Q.h)
  for (let i = 0; i < n; i++) {
    const c = [0, 1, 2].map(k => clamp((Q.rgb[i * 3 + k] - lo[k]) / (hi[k] - lo[k]), 0, 1))
    const s = satC(c, 1.3)
    id.data[i * 4] = s[0] * 255; id.data[i * 4 + 1] = s[1] * 255; id.data[i * 4 + 2] = s[2] * 255; id.data[i * 4 + 3] = 255
  }
  x.putImageData(id, 0, 0)
  const blob = await new Promise<Blob | null>(r => big.toBlob(r, 'image/jpeg', 0.9))
  if (!blob) return null
  let res: Response
  try { res = await fetch(`${TRACE}/search?cutBorders`, { method: 'POST', body: blob, headers: { 'Content-Type': 'image/jpeg' } }) } catch { return { err: 'trace.moe: sin conexión' } }
  if (res.status === 402 || res.status === 429) { traceBlocked = Date.now() + 10 * 60_000; return { err: res.status === 402 ? 'trace.moe: se terminó la cuota gratis del mes' : 'trace.moe: demasiadas búsquedas, esperá un rato' } }
  if (!res.ok) return { err: `trace.moe: error ${res.status}` }
  const j = await res.json() as { result?: { similarity: number; image: string; filename?: string; episode?: number | string | null; at?: number }[] }
  const hit = j.result?.[0]
  // below ~0.93 trace.moe returns look-alikes from other shows
  if (!hit || hit.similarity < 0.93) return null
  try {
    const im = await loadImg(`${hit.image}${hit.image.includes('?') ? '&' : '?'}size=l`)
    const name = (hit.filename ?? '').replace(/\[[^\]]*\]|\([^)]*\)|\.\w+$/g, '').trim()
    return { im: cropBars(grab(im, im.naturalWidth, im.naturalHeight, 320)), label: `${name || 'anime'}${hit.episode ? ` ep ${hit.episode}` : ''}`, sim: hit.similarity }
  } catch { return { err: 'trace.moe: no se pudo bajar la imagen' } }
}

// ------------------------------------------------------------------ main
interface EFrame { t: number; im: Img; q: Img }
interface PairHit { src: PairSource; asset?: AssetMeta; t?: number; fit: Fit; O: Img }
/** For each edit frame: its original (user's clips first, then trace.moe), verified. Colour pairs go to px. */
async function findPairs(frames: (EFrame | null)[], own: AssetMeta[], px: Px[], notes: string[], onProgress: Progress, label: string, opts: { useTrace?: boolean; maxTrace?: number; refineTime?: boolean }) {
  const hits: (PairHit | null)[] = frames.map(() => null)
  const rejected: PairSource[] = []
  onProgress(`${label}: buscando las escenas en tus clips…`, 0.12)
  const index = own.length ? await clipIndex(own, p => onProgress(`${label}: buscando las escenas en tus clips…`, 0.12 + 0.3 * p)) : []
  let traceLeft = opts.useTrace === false ? 0 : (opts.maxTrace ?? 6)
  for (let f = 0; f < frames.length; f++) {
    const fr = frames[f]
    if (!fr) continue
    const E = fr.im
    onProgress(`${label}: escena ${f + 1}/${frames.length}…`, 0.42 + 0.5 * (f / frames.length))
    // 1) the user's clips: coarse shape match on every indexed frame, then refine the best 3
    let got: PairHit | null = null
    if (index.length) {
      const Ec = resize(E, E.w >= E.h ? 16 : Math.max(6, Math.round(16 * E.w / E.h)))
      const scored = index.map(c => {
        const full = Math.min(c.im.w / Ec.w, c.im.h / Ec.h)
        const sc = [full, full * 0.8, full * 0.64, full * 0.5, Math.max(c.im.w / Ec.w, c.im.h / Ec.h)]
        return { c, fit: searchFit(Ec, c.im, sc, 2) }
      }).sort((a, b) => b.fit.ncc - a.fit.ncc).slice(0, 3)
      for (const s of scored) {
        if (s.fit.ncc < 0.5) break
        const O = await clipFrameAt(s.c.asset, s.c.t, 320)
        if (!O) continue
        const fit = alignPair(E, O)
        if (fit.ncc > (got?.fit.ncc ?? 0.78)) got = { O, fit, asset: s.c.asset, t: s.c.t, src: { kind: 'clip', label: `${s.c.asset.name} @${s.c.t.toFixed(1)}s`, score: +fit.ncc.toFixed(3) } }
      }
      // the index has 2 frames a second: look around for the exact moment
      const ga = got?.asset
      if (got && ga && opts.refineTime && ga.kind === 'video') {
        const { v: ev } = normalised(E)
        for (const dt of [-0.25, -0.12, 0.12, 0.25]) {
          const t = got.t! + dt
          if (t < 0 || (ga.duration && t > ga.duration)) continue
          const O = await clipFrameAt(ga, t, 320)
          if (!O) continue
          const n = nccAt(E, ev, O, got.fit.s, got.fit.x, got.fit.y)
          if (n > got.fit.ncc + 0.003) got = { ...got, O, t, fit: { ...got.fit, ncc: n } }
        }
      }
    }
    // 2) trace.moe: the original frame of the episode
    if (!got && traceLeft > 0 && E.w < E.h * 1.15) { traceLeft = 0; notes.push('El edit es vertical/recortado: trace.moe no encuentra recortes, usá tus clips originales.') }
    if (!got && traceLeft > 0) {
      traceLeft--
      const r = await traceOriginal(fr.q)
      if (r && 'err' in r) { if (!notes.includes(r.err)) notes.push(r.err); if (Date.now() < traceBlocked) traceLeft = 0 }
      else if (r) {
        const fit = alignPair(E, r.im)
        if (fit.ncc > 0.88) got = { O: r.im, fit, src: { kind: 'trace', label: r.label, score: +fit.ncc.toFixed(3) } }
      }
      // trace.moe allows one search at a time per user
      await new Promise(res => setTimeout(res, 400))
    }
    if (!got) continue
    const before = px.length
    correspondences(E, got.O, got.fit, px)
    // verify the pair: same edges, and the colours must follow ONE curve per channel (a wrong
    // scene gives scattered colour pairs that no CC explains)
    const mine = px.slice(before)
    const edge = edgeNcc(E, got.O, got.fit)
    const err = mine.length > 200 ? fitGrade(mine.filter((_, i) => i % Math.max(1, Math.floor(mine.length / 3000)) === 0)).err : 1
    got.src.edge = +edge.toFixed(3); got.src.err = +err.toFixed(4)
    if (mine.length > 200 && edge > EDGE_OK && err < ERR_OK) hits[f] = got
    else { px.length = before; rejected.push(got.src) }
  }
  return { hits, rejected }
}
function gradeEffect(px: Px[]): { effect: Effect; error: number; errorBefore: number } {
  // keep the fit fast: at most ~20k colour pairs
  const step = Math.max(1, Math.floor(px.length / 20000))
  const g = fitGrade(step > 1 ? px.filter((_, i) => i % step === 0) : px)
  const params: Record<string, number> = { ...defaultParams('sx_color_match'), sat: +g.sat.toFixed(3), mix: 1 }
  g.curves.forEach((pts, ch) => pts.forEach((v, k) => { params['rgb'[ch] + k] = +v.toFixed(4) }))
  return { effect: { id: uid('fx'), type: 'sx_color_match', enabled: true, params, paramKeyframes: {} }, error: g.err, errorBefore: g.errBefore }
}

/** Measure the edit's CC from original/edited frame pairs. effect = null when no pair was found. */
export async function gradeFromPairs(ref: AssetMeta, clips: AssetMeta[], onProgress: Progress, opts: { frames?: number; useTrace?: boolean; maxTrace?: number } = {}): Promise<CCPairResult> {
  const notes: string[] = []
  const px: Px[] = []
  onProgress('Copy CC: tomando cuadros del edit…', 0.02)
  const frames = await editFrames(ref, opts.frames ?? 8, p => onProgress('Copy CC: tomando cuadros del edit…', 0.02 + 0.1 * p))
  if (!frames.length) return { effect: null, pairs: [], notes: ['El edit no tiene cuadros útiles (todo fundidos o flashes).'] }
  const own = clips.filter(a => a.id !== ref.id && (a.kind === 'video' || a.kind === 'image'))
  const { hits, rejected } = await findPairs(frames, own, px, notes, onProgress, 'Copy CC', opts)
  const pairs = hits.filter((h): h is PairHit => !!h).map(h => h.src)
  if (!pairs.length || px.length < 400) return { effect: null, pairs, rejected, notes: notes.length ? notes : ['No encontré las escenas originales del edit.'] }
  onProgress('Copy CC: midiendo el CC…', 0.95)
  return { ...gradeEffect(px), pairs, rejected, notes }
}

/** Where a shot of the template comes from in the user's clips: the exact moment and framing. */
export interface SceneMatch { asset: AssetMeta; t: number; cx: number; cy: number; zoom: number; score: number }
export interface TemplateScenesResult { scenes: (SceneMatch | null)[]; effect: Effect | null; error?: number; errorBefore?: number; pairs: PairSource[]; anime: string[]; notes: string[] }
/**
 * Plantilla IA: look up each template shot (one frame per time given) in the user's clips —
 * exact moment + framing (centre / zoom of the crop the editor used) — and measure the
 * editor's CC from every verified pair (trace.moe fills in shots the clips don't have).
 */
export async function matchTemplateScenes(ref: AssetMeta, times: number[], clips: AssetMeta[], onProgress: Progress, opts: { useTrace?: boolean; maxTrace?: number } = {}): Promise<TemplateScenesResult> {
  const notes: string[] = []
  const px: Px[] = []
  onProgress('Escenas: tomando cuadros del template…', 0.02)
  const v = await openVideo(srcOf(ref))
  const frames: (EFrame | null)[] = []
  for (let i = 0; i < times.length; i++) {
    await seekTo(v, times[i])
    const im = cropBars(grab(v, v.videoWidth || 16, v.videoHeight || 9, 160))
    const l = meanLuma(im)
    frames.push(l < 0.07 || l > 0.9 || !normalised(resize(im, 24)).ok ? null : { t: times[i], im, q: grab(v, v.videoWidth || 16, v.videoHeight || 9, 480) })
    onProgress('Escenas: tomando cuadros del template…', 0.02 + 0.1 * (i / times.length))
  }
  v.removeAttribute('src'); v.load()
  const own = clips.filter(a => a.id !== ref.id && (a.kind === 'video' || a.kind === 'image'))
  const { hits } = await findPairs(frames, own, px, notes, onProgress, 'Escenas', { ...opts, refineTime: true })
  const scenes = hits.map((h, i) => {
    if (!h || h.src.kind !== 'clip' || !h.asset) return null
    const E = frames[i]!.im
    const cw = h.fit.s * E.w, ch = h.fit.s * E.h
    return { asset: h.asset, t: h.t ?? 0, cx: (h.fit.x + cw / 2) / h.O.w, cy: (h.fit.y + ch / 2) / h.O.h, zoom: Math.min(h.O.w / cw, h.O.h / ch), score: h.fit.ncc }
  })
  const pairs = hits.filter((h): h is PairHit => !!h).map(h => h.src)
  const anime = [...new Set(pairs.filter(p => p.kind === 'trace').map(p => p.label))]
  if (!pairs.length || px.length < 400) return { scenes, effect: null, pairs, anime, notes }
  onProgress('Escenas: midiendo el CC del editor…', 0.95)
  return { scenes, ...gradeEffect(px), pairs, anime, notes }
}
