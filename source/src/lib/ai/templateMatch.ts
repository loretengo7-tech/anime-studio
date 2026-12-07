/**
 * ANIME STUDIO — "Reemplazo directo": compare & correct loop.
 *
 * Renders our edit with the EXPORT compositor, measures it against the reference
 * scene by scene on time-aligned frames, and tunes that scene's effect parameters
 * and camera keyframes until every metric is inside its tolerance (or the
 * iteration cap is hit):
 *   colour     mean luma, contrast, saturation, cast (+ histogram, scored only)
 *   camera     global motion by block matching: shake RMS, travel, zoom
 *   flashes    peak and timing
 *   look       sharpness (blur), glow spill, chromatic aberration
 * Every knob is updated with a secant step (proportional on the first step), so
 * a couple of re-renders usually lands it. The report has before/after scores.
 */
import type { AssetMeta, Clip, ProjectDoc, EffectInstance as Effect, Keyframe } from '@/lib/engine/types'
import { makeClipBase, uid, defaultLabel } from '@/lib/engine/types'
import { defaultParams } from '@/lib/engine/effects'
import type { EditAnalysis } from './editTemplate'
import { estimateMotion, shotMotion, type MotionSample } from './motionMeasure'

type Progress = (phase: string, progress: number) => void

const RATE = 30          // analysis frames per second
const MAX_FRAMES = 48    // per scene (contiguous, from the scene start)
const A_MAX = 384        // analysis render size (longest side)
const M_W = 80           // motion estimation width

// ------------------------------------------------------------------ measurement

export interface FrameStats {
  luma: number; std: number; sat: number; cast: [number, number, number]
  hist: Float32Array; sharp: number; glow: number; ca: number
  mlum: Float32Array
}

export interface SceneMetrics {
  luma: number; std: number; sat: number; cast: [number, number, number]
  hist: Float32Array
  sharp: number; glow: number; ca: number
  shake: number; travel: number; zoom: number
  flashPeak: number; flashAt: number
  /** onset (absolute s) and length (s) of the scene's brightest flash; -1 = none */
  flashOn: number; flashLen: number
  samples: MotionSample[]
}

function boxBlur(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length)
  for (let y = 0; y < h; y++) {
    let acc = 0, n = 0
    for (let x = -r; x < w + r; x++) {
      if (x + r < w) { acc += src[y * w + x + r]; n++ }
      if (x - r - 1 >= 0) { acc -= src[y * w + x - r - 1]; n-- }
      if (x >= 0 && x < w) tmp[y * w + x] = acc / n
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0, n = 0
    for (let y = -r; y < h + r; y++) {
      if (y + r < h) { acc += tmp[(y + r) * w + x]; n++ }
      if (y - r - 1 >= 0) { acc -= tmp[(y - r - 1) * w + x]; n-- }
      if (y >= 0 && y < h) out[y * w + x] = acc / n
    }
  }
  return out
}

/** Horizontal misregistration of R against B (px), from gradient cross-correlation in a region. */
function channelShift(d: Uint8ClampedArray, w: number, h: number, x0: number, x1: number): number {
  const R = 5
  const c = new Float64Array(2 * R + 1)
  for (let y = 2; y < h - 2; y += 1) {
    for (let x = Math.max(R + 1, x0); x < Math.min(w - R - 1, x1); x++) {
      const i = (y * w + x) * 4
      const gb = d[i + 4 + 2] - d[i - 4 + 2]
      if (gb === 0) continue
      for (let s = -R; s <= R; s++) {
        const j = (y * w + x + s) * 4
        c[s + R] += gb * (d[j + 4] - d[j - 4])
      }
    }
  }
  let bi = R
  for (let i = 0; i < c.length; i++) if (c[i] > c[bi]) bi = i
  let s = bi - R
  if (bi > 0 && bi < c.length - 1) {
    const a = c[bi - 1], b = c[bi], e = c[bi + 1], den = a - 2 * b + e
    if (den < 0) s += 0.5 * (a - e) / den
  }
  return s
}

export function frameStats(img: ImageData, mw = M_W): FrameStats {
  const { width: w, height: h, data: d } = img
  const n = w * h
  const lum = new Float32Array(n)
  const hist = new Float32Array(48)
  let sl = 0, sl2 = 0, ss = 0, sn = 0, sr = 0, sg = 0, sb = 0
  for (let i = 0; i < n; i++) {
    const r = d[i * 4] / 255, g = d[i * 4 + 1] / 255, b = d[i * 4 + 2] / 255
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
    lum[i] = l; sl += l; sl2 += l * l
    sr += r; sg += g; sb += b
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
    if (mx > 0.05) { ss += (mx - mn) / mx; sn++ }
    hist[Math.min(15, (r * 16) | 0)]++; hist[16 + Math.min(15, (g * 16) | 0)]++; hist[32 + Math.min(15, (b * 16) | 0)]++
  }
  for (let i = 0; i < 48; i++) hist[i] /= n
  const luma = sl / n, std = Math.sqrt(Math.max(0, sl2 / n - luma * luma))
  const m = (sr + sg + sb) / (3 * n)
  // sharpness: mean |laplacian| relative to the contrast (content-normalised)
  let lap = 0
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x
    lap += Math.abs(4 * lum[i] - lum[i - 1] - lum[i + 1] - lum[i - w] - lum[i + w])
  }
  const sharp = lap / Math.max(1, (w - 2) * (h - 2)) / Math.max(0.03, std)
  // glow: light spilled from bright areas into darker surroundings
  const bl = boxBlur(lum, w, h, Math.max(2, Math.round(Math.max(w, h) / 96)))
  let gs = 0, gn = 0
  for (let i = 0; i < n; i++) if (lum[i] < 0.6) { gs += Math.max(0, bl[i] - lum[i]); gn++ }
  const glow = gn ? gs / gn : 0
  // chromatic aberration: R vs B registration on both sides of the frame (radial or lateral)
  const caL = channelShift(d, w, h, 0, Math.floor(w * 0.45)), caR = channelShift(d, w, h, Math.ceil(w * 0.55), w)
  const ca = (Math.abs(caL) + Math.abs(caR)) / 2
  // small luma copy for the motion estimate
  const mh = Math.max(8, Math.round(mw * h / w))
  const mlum = new Float32Array(mw * mh)
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
    const x0 = Math.floor(x * w / mw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * w / mw))
    const y0 = Math.floor(y * h / mh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / mh))
    let a = 0, c = 0
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { a += lum[yy * w + xx]; c++ }
    mlum[y * mw + x] = a / c
  }
  return { luma, std, sat: sn ? ss / sn : 0, cast: [sr / n - m, sg / n - m, sb / n - m], hist, sharp, glow, ca, mlum }
}

/** Scene metrics from its time-ordered frames (RATE apart). `pxPerA` = comp px per analysis px. */
export function sceneMetrics(fr: FrameStats[], compW: number, pxPerA: number, times: number[] = [], base?: MotionSample[]): SceneMetrics {
  const k = fr.length
  const avg = (f: (s: FrameStats) => number) => fr.reduce((a, s) => a + f(s), 0) / Math.max(1, k)
  const hist = new Float32Array(48)
  for (const s of fr) for (let i = 0; i < 48; i++) hist[i] += s.hist[i] / k
  // flashes: brightness above the scene's median
  const lumas = fr.map(s => s.luma)
  const med = [...lumas].sort((a, b) => a - b)[Math.floor(k / 2)] ?? 0
  let flashPeak = 0, flashAt = -1, pi = -1
  lumas.forEach((l, i) => { if (l - med > flashPeak) { flashPeak = l - med; flashAt = i / RATE; pi = i } })
  let flashOn = -1, flashLen = 0
  if (flashPeak > 0.12 && pi >= 0) {
    const thr = Math.max(0.08, flashPeak * 0.4)
    let i0 = pi, i1 = pi
    while (i0 > 0 && lumas[i0 - 1] - med > thr) i0--
    while (i1 < k - 1 && lumas[i1 + 1] - med > thr) i1++
    flashOn = (times[i0] ?? i0 / RATE) - 0.5 / RATE
    flashLen = (i1 - i0 + 1) / RATE
  }
  // camera: global motion between consecutive frames
  const mh = fr[0] ? fr[0].mlum.length / M_W : 1
  const samples: MotionSample[] = new Array(k)
  for (let i = 1; i < k; i++) {
    // flash frames have no usable texture: keep the previous estimate
    if (Math.abs(lumas[i] - lumas[i - 1]) > 0.12) { samples[i] = { dx: 0, dy: 0, ds: 1 }; continue }
    samples[i] = estimateMotion(fr[i - 1].mlum, fr[i].mlum, M_W, mh)
  }
  // camera only: subtract the motion of the same frames rendered without the camera (the footage's own motion)
  const cam = base ? samples.map((m, i) => m && base[i] ? { dx: m.dx - base[i].dx, dy: m.dy - base[i].dy, ds: m.ds / Math.max(1e-3, base[i].ds) } : m) : samples
  const sm = k >= 4 ? shotMotion(cam, 0, k - 1, RATE, compW / M_W) : { shake: 0, travel: 0, zoom: 0 }
  return {
    luma: avg(s => s.luma), std: avg(s => s.std), sat: avg(s => s.sat),
    cast: [avg(s => s.cast[0]), avg(s => s.cast[1]), avg(s => s.cast[2])],
    hist, sharp: avg(s => s.sharp), glow: avg(s => s.glow), ca: avg(s => s.ca) * pxPerA,
    shake: sm.shake, travel: sm.travel, zoom: sm.zoom, flashPeak, flashAt, flashOn, flashLen, samples,
  }
}

// ------------------------------------------------------------------ scoring

export interface MetricRow { key: string; label: string; ref: number; before: number; after: number; tol: number; ok: boolean }

interface Check { key: string; label: string; ref: number; got: number; tol: number; err: number; pass: boolean; weight: number }

function checks(r: SceneMetrics, g: SceneMetrics, own: Set<string> = new Set()): Check[] {
  const out: Check[] = []
  const add = (key: string, label: string, ref: number, got: number, tol: number, weight = 1, err = Math.abs(got - ref) / tol) =>
    out.push({ key, label, ref, got, tol, err, pass: err <= 1, weight })
  // colour is Copy CC's job: the template only matches it when asked to
  add('luma', 'Luminancia', r.luma, g.luma, 0.04)
  add('std', 'Contraste', r.std, g.std, 0.035)
  add('sat', 'Saturación', r.sat, g.sat, 0.05)
  if (MATCH_COLOR) {
  const castErr = Math.max(...[0, 1, 2].map(i => Math.abs(g.cast[i] - r.cast[i])))
  add('cast', 'Tinte (cast)', 0, castErr, 0.05)
  }
  let inter = 0
  for (let i = 0; i < 48; i++) inter += Math.min(r.hist[i], g.hist[i])
  inter /= 3
  // the histogram depends on the footage too: scored, never a failure on its own
  if (MATCH_COLOR) out.push({ key: 'hist', label: 'Histograma', ref: 1, got: inter, tol: 0.35, err: (1 - inter) / 0.35, pass: true, weight: 1 })
  add('shake', 'Shake (px RMS)', r.shake, g.shake, Math.max(1.5, 0.25 * r.shake))
  add('travel', 'Paneo (px)', r.travel, g.travel, Math.max(12, 0.3 * r.travel))
  add('zoom', 'Zoom', r.zoom, g.zoom, Math.max(0.03, 0.25 * Math.abs(r.zoom)))
  const hasFlash = r.flashPeak > 0.15 || g.flashPeak > 0.15
  add('flash', 'Flash (pico)', r.flashPeak, g.flashPeak, 0.12, hasFlash ? 1.5 : 0.5)
  if (r.flashOn >= 0 && g.flashOn >= 0) {
    add('flashAt', 'Flash (inicio, s)', r.flashOn, g.flashOn, 1.5 / RATE)
    add('flashLen', 'Flash (duración, s)', r.flashLen, g.flashLen, 1.5 / RATE, 0.7)
  }
  // look metrics also see the footage (detail, coloured edges): we only chase what the TEMPLATE adds
  // (blur, glow, aberration), never "less" of something our own effect did not put there
  const ls = Math.log(r.sharp), lg = Math.log(Math.max(1e-4, g.sharp)), tb = Math.log(1.8)
  add('blur', 'Nitidez (log)', ls, lg, tb, 0.7, own.has('blur') ? Math.abs(lg - ls) / tb : Math.max(0, lg - ls) / tb)
  const tg = Math.max(0.006, 0.35 * r.glow)
  add('glow', 'Glow', r.glow, g.glow, tg, 0.8, own.has('glow') ? Math.abs(g.glow - r.glow) / tg : Math.max(0, r.glow - g.glow) / tg)
  const tc = Math.max(1, 0.3 * r.ca)
  add('ca', 'Aberración cromática (px)', r.ca, g.ca, tc, 0.8, own.has('ca') ? Math.abs(g.ca - r.ca) / tc : Math.max(0, r.ca - g.ca) / tc)
  return out
}

function score(cs: Check[]): number {
  let s = 0, w = 0
  for (const c of cs) { s += c.weight * Math.exp(-0.5 * c.err * c.err); w += c.weight }
  return Math.round(100 * s / Math.max(1e-6, w))
}

// ------------------------------------------------------------------ knobs (secant tuning)

interface Knob {
  label: string
  get(): number
  set(v: number): void
  min: number; max: number; maxStep: number
  /** initial guess of d(metric)/d(param) */
  slope0: number
  hist: [number, number][]
  /** the metric does not answer this knob on this footage: left at its best value */
  frozen?: boolean
  /** adaptive step gain (RPROP-like): halves when the error changes sign (overshoot), grows otherwise */
  gain?: number
  lastErr?: number
}

function step(k: Knob, metric: number, target: number, liveSlope?: number): boolean {
  if (k.frozen) return false
  const p = k.get()
  k.hist.push([p, metric])
  // stuck: the last move barely changed the metric (e.g. glow on footage with no highlights) →
  // go back to the value that was closest and stop pushing it (it only damaged the rest)
  if (k.hist.length >= 3) {
    const [pa, ma] = k.hist[k.hist.length - 2], [pb, mb] = k.hist[k.hist.length - 1]
    const wanted = Math.abs(target - ma)
    if (Math.abs(pb - pa) > 1e-3 && wanted > 1e-6 && Math.abs(mb - ma) < 0.12 * wanted) {
      const best = k.hist.reduce((x, y) => Math.abs(y[1] - target) < Math.abs(x[1] - target) ? y : x)
      k.set(best === k.hist[k.hist.length - 1] ? k.hist[0][0] : best[0])
      k.frozen = true
      return true
    }
  }
  let slope = liveSlope ?? k.slope0
  if (liveSlope === undefined && k.hist.length >= 2) {
    const [p0, m0] = k.hist[k.hist.length - 2], [p1, m1] = k.hist[k.hist.length - 1]
    const s = (m1 - m0) / (p1 - p0)
    if (Number.isFinite(s) && Math.abs(p1 - p0) > 1e-6 && Math.sign(s) === Math.sign(k.slope0) && Math.abs(s) > Math.abs(k.slope0) * 0.05) slope = s
  }
  const err = target - metric
  let gain = k.gain ?? (liveSlope !== undefined ? 0.7 : 1)
  if (k.lastErr !== undefined) gain = Math.sign(err) !== Math.sign(k.lastErr) ? gain * 0.5 : Math.min(1, gain * 1.2)
  k.gain = gain; k.lastErr = err
  let d = err / slope * gain
  d = Math.max(-k.maxStep, Math.min(k.maxStep, d))
  const v = Math.max(k.min, Math.min(k.max, p + d))
  if (Math.abs(v - p) < 1e-5) return false
  k.set(+v.toFixed(4))
  return true
}

// ------------------------------------------------------------------ doc helpers

const isCamProp = (p: string) => p === 'x' || p === 'y' || p === 'scale' || p === 'rotation'

function fxOf(layer: Clip, type: string, tag: string, init: Record<string, number> = {}): Effect {
  layer.effects = layer.effects ?? []
  let e = layer.effects.find(x => x.type === type && (x as Effect & { matchTag?: string }).matchTag === tag)
  if (!e) {
    e = { id: uid('fx'), type, enabled: true, params: { ...defaultParams(type), ...init }, paramKeyframes: {} } as Effect
    ;(e as Effect & { matchTag?: string }).matchTag = tag
    layer.effects.push(e)
  }
  return e
}

function smoothArr(v: number[], r: number): number[] {
  return v.map((_, i) => { let a = 0, n = 0; for (let k = Math.max(0, i - r); k <= Math.min(v.length - 1, i + r); k++) { a += v[k]; n++ } return a / n })
}

interface SceneState {
  i: number; start: number; end: number
  layerId: string | null
  knobs: Map<string, Knob>
  cam: { nullId: string; base: Map<string, { t: number[]; v: number[] }>; gS: number; gT: number; gZ: number } | null
  actions: string[]
  before: Check[] | null
  last: Check[] | null
  pass: boolean
  iterations: number
}

// ------------------------------------------------------------------ rendering + reference frames

async function referenceFrames(ref: AssetMeta, times: number[], w: number, h: number, isCancelled: () => boolean): Promise<FrameStats[]> {
  const { mediaManager } = await import('@/lib/media/mediaManager')
  const url = mediaManager.urlOf(ref.id) || ref.proxyUrl || ref.url
  if (!url) throw new Error('El video del template no está cargado')
  const v = document.createElement('video')
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.src = url
  await new Promise<void>((res, rej) => { v.onloadeddata = () => res(); v.onerror = () => rej(new Error('No se pudo abrir el template')); v.load() })
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  const out: FrameStats[] = []
  try {
    for (const t of times) {
      if (isCancelled()) throw new Error('Cancelled')
      await new Promise<void>(res => {
        let done = false
        const fin = () => { if (done) return; done = true; clearTimeout(cap); v.removeEventListener('seeked', fin); res() }
        const cap = setTimeout(fin, 3000)
        v.addEventListener('seeked', fin)
        v.currentTime = Math.min(Math.max(0, (v.duration || 1e9) - 0.01), t)
      })
      ctx.drawImage(v, 0, 0, w, h)
      out.push(frameStats(ctx.getImageData(0, 0, w, h)))
    }
  } finally { v.removeAttribute('src'); v.load() }
  return out
}

async function renderedFrames(doc: ProjectDoc, times: number[], w: number, h: number, isCancelled: () => boolean, onFrame?: (i: number) => void): Promise<FrameStats[]> {
  const { renderFrames } = await import('@/lib/engine/exporter')
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  const out: FrameStats[] = []
  await renderFrames(doc, times, w, h, (i, cv) => {
    ctx.drawImage(cv, 0, 0, w, h)
    out.push(frameStats(ctx.getImageData(0, 0, w, h)))
    onFrame?.(i)
  }, isCancelled)
  return out
}

// ------------------------------------------------------------------ main loop

export interface SceneReport {
  i: number; start: number; end: number
  before: number; after: number; pass: boolean; iterations: number
  metrics: MetricRow[]
  actions: string[]
}
export interface MatchReport { scenes: SceneReport[]; iterations: number; passAll: boolean; ms: number }
export interface MatchOptions { maxIter?: number; isCancelled?: () => boolean }

/** Scene k's layer in the main timeline (the shot the template's segment k became). */
function layerFor(doc: ProjectDoc, start: number, end: number): Clip | null {
  // the shot that covers the scene's middle (cuts measured at the analysis rate can be a frame off)
  const mid = (start + end) / 2
  const cands = doc.clips.filter(c => (c.kind === 'precomp' || c.kind === 'video' || c.kind === 'image') && !c.templateSlot && c.start <= mid && c.start + c.duration > mid)
  cands.sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start))
  return cands[0] ?? null
}

let MATCH_COLOR = false
export async function matchTemplate(
  doc0: ProjectDoc, a: Omit<EditAnalysis, 'frames'>, ref: AssetMeta, opts: MatchOptions, onProgress: Progress,
): Promise<{ doc: ProjectDoc; report: MatchReport }> {
  const t0 = performance.now()
  MATCH_COLOR = !!(opts as { matchColor?: boolean }).matchColor
  const isCancelled = opts.isCancelled ?? (() => false)
  const maxIter = Math.max(1, opts.maxIter ?? 4)
  const doc: ProjectDoc = JSON.parse(JSON.stringify(doc0))
  const W = doc.composition.width, H = doc.composition.height
  const k = A_MAX / Math.max(W, H)
  const aw = Math.max(16, Math.round(W * k / 2) * 2), ah = Math.max(16, Math.round(H * k / 2) * 2)
  const pxPerA = W / aw

  // time-aligned samples per scene (skip the frame at each cut)
  const scenes: SceneState[] = a.segments.map((s, i) => ({ i, start: s.start, end: s.end, layerId: null, knobs: new Map(), cam: null, actions: [], before: null, last: null, pass: false, iterations: 0 }))
  const timesOf = (s: SceneState) => {
    const n = Math.min(MAX_FRAMES, Math.floor((s.end - s.start) * RATE) - 1)
    const ts: number[] = []
    for (let j = 1; j < n; j++) ts.push(+(s.start + (j + 0.5) / RATE).toFixed(4))
    return ts
  }
  const allTimes = scenes.map(timesOf)
  const total = allTimes.reduce((x, t) => x + t.length, 0)

  onProgress('Leyendo el template cuadro a cuadro…', 0.02)
  const refM: (SceneMetrics | null)[] = []
  {
    const flat = allTimes.flat()
    const st = await referenceFrames(ref, flat, aw, ah, isCancelled)
    let o = 0
    for (const ts of allTimes) { refM.push(ts.length >= 3 ? sceneMetrics(st.slice(o, o + ts.length), W, pxPerA, ts) : null); o += ts.length }
  }

  // the same frames without the camera (null keys stripped): what the footage itself moves,
  // subtracted so the camera metrics compare only the camera
  const baseOf = new Map<number, MotionSample[]>()
  const ensureBase = async (list: SceneState[]) => {
    const need = list.filter(s => !baseOf.has(s.i) && refM[s.i])
    if (!need.length) return
    const nb: ProjectDoc = JSON.parse(JSON.stringify(doc))
    for (const c of nb.clips) if (c.kind === 'null') c.keyframes = (c.keyframes ?? []).filter(t => !isCamProp(t.property))
    onProgress('Midiendo el movimiento propio de tus clips…', 0.06)
    const st = await renderedFrames(nb, need.flatMap(s => allTimes[s.i]), aw, ah, isCancelled)
    let o = 0
    for (const s of need) { const n = allTimes[s.i].length; baseOf.set(s.i, sceneMetrics(st.slice(o, o + n), W, pxPerA).samples); o += n }
  }
  const measure = async (list: SceneState[], it: number): Promise<void> => {
    await ensureBase(list)
    const ts = list.flatMap(s => allTimes[s.i])
    let done = 0
    const st = await renderedFrames(doc, ts, aw, ah, isCancelled, () => {
      done++
      if (done % 8 === 0) onProgress(`Comparando con el template (pasada ${it + 1}/${maxIter + 1})…`, 0.08 + 0.9 * (it + done / Math.max(1, ts.length)) / (maxIter + 1))
    })
    let o = 0
    for (const s of list) {
      const n = allTimes[s.i].length
      const r = refM[s.i]
      if (r) {
        const g = sceneMetrics(st.slice(o, o + n), W, pxPerA, allTimes[s.i], baseOf.get(s.i))
        const cs = checks(r, g, new Set(s.knobs.keys()))
        ;(s as SceneState & { got?: SceneMetrics }).got = g
        s.last = cs
        if (!s.before) s.before = cs
        s.pass = cs.every(c => c.pass)
      } else { s.pass = true }
      o += n
    }
  }

  // ---- knobs of a scene (created lazily, only for what is off)
  const colorKnobs = (s: SceneState, layer: Clip) => {
    const kn = s.knobs
    if (!kn.has('luma')) {
      const e = fxOf(layer, 'exposure', 'match')
      kn.set('luma', { label: 'Exposure', get: () => e.params.stops as number, set: v => { e.params.stops = v }, min: -2.5, max: 2.5, maxStep: 1, slope0: 0.12, hist: [] })
    }
    if (!kn.has('std')) {
      const e = fxOf(layer, 'contrast', 'match')
      kn.set('std', { label: 'Contraste', get: () => e.params.amount as number, set: v => { e.params.amount = v }, min: -0.9, max: 0.9, maxStep: 0.4, slope0: 0.12, hist: [] })
    }
    if (!kn.has('sat')) {
      const e = fxOf(layer, 'saturation', 'match')
      kn.set('sat', { label: 'Saturación', get: () => e.params.amount as number, set: v => { e.params.amount = v }, min: -1, max: 1, maxStep: 0.5, slope0: 0.3, hist: [] })
    }
    for (const [ci, key] of [[0, 'red'], [1, 'green'], [2, 'blue']] as const) {
      if (kn.has('cast' + ci)) continue
      const e = fxOf(layer, 'color_balance', 'match')
      kn.set('cast' + ci, { label: 'Color balance ' + key, get: () => e.params[key] as number, set: v => { e.params[key] = v }, min: -0.25, max: 0.25, maxStep: 0.1, slope0: 0.6, hist: [] })
    }
  }

  const camOf = (s: SceneState, layer: Clip) => {
    if (s.cam) return s.cam
    let nul = layer.parentId ? doc.clips.find(c => c.id === layer.parentId) ?? null : null
    if (!nul) {
      // the template moves but our shot has no camera: bring the measured move in
      const mm = a.motion?.[s.i] ?? { t: [0], x: [0], y: [0], scale: [1] }
      const len = s.end - s.start
      const kf = (vals: number[]): Keyframe[] => mm.t.map((t, i) => ({ id: uid('kf'), time: Math.min(len, t), value: +vals[i].toFixed(3), easing: 'linear' as const }))
      let track = doc.tracks.find(t => t.name === 'Cámara (template)')
      if (!track) { track = { id: uid('track'), kind: 'video', name: 'Cámara (template)', locked: false, visible: true, muted: false, height: 36 }; doc.tracks = [track, ...doc.tracks] }
      nul = { ...makeClipBase(track.id, `Cámara ${s.i + 1}`, s.start, len), kind: 'null', label: defaultLabel('null'),
        keyframes: [{ property: 'x', keyframes: kf(mm.x) }, { property: 'y', keyframes: kf(mm.y) }, { property: 'scale', keyframes: kf(mm.scale) }] } as unknown as Clip
      doc.clips.push(nul)
      layer.parentId = nul.id
      s.actions.push('Cámara del template agregada (null con paneo/zoom/shake medidos)')
    }
    const base = new Map<string, { t: number[]; v: number[] }>()
    for (const tr of nul.keyframes ?? []) if (isCamProp(tr.property)) base.set(tr.property, { t: tr.keyframes.map(x => x.time), v: tr.keyframes.map(x => x.value as number) })
    s.cam = { nullId: nul.id, base, gS: 1, gT: 1, gZ: 1 }
    return s.cam
  }
  const applyCam = (s: SceneState) => {
    const cam = s.cam!
    const nul = doc.clips.find(c => c.id === cam.nullId)
    if (!nul) return
    for (const tr of nul.keyframes ?? []) {
      const b = cam.base.get(tr.property)
      if (!b || b.v.length !== tr.keyframes.length) continue
      if (tr.property === 'scale') { tr.keyframes.forEach((x, i) => { x.value = +(1 + (b.v[i] - 1) * cam.gZ).toFixed(4) }); continue }
      if (tr.property === 'rotation') { tr.keyframes.forEach((x, i) => { x.value = +(b.v[i] * cam.gS).toFixed(3) }); continue }
      const dt = b.t.length > 1 ? (b.t[b.t.length - 1] - b.t[0]) / (b.t.length - 1) : 1 / RATE
      const sm = smoothArr(b.v, Math.max(1, Math.round(0.15 / Math.max(1e-3, dt))))
      tr.keyframes.forEach((x, i) => { x.value = +(sm[i] * cam.gT + (b.v[i] - sm[i]) * cam.gS).toFixed(3) })
    }
  }

  const flashClips = (s: SceneState) => doc.clips.filter(c => c.kind === 'solid' && (c as Clip & { color?: string }).color?.toLowerCase() === '#ffffff' && /flash/i.test(c.name) && c.start < s.end - 0.02 && c.start + c.duration > s.start + 0.5 / RATE)

  const correct = (s: SceneState) => {
    const r = refM[s.i], g = (s as SceneState & { got?: SceneMetrics }).got
    if (!r || !g || !s.last) return
    const layer = (s.layerId && doc.clips.find(c => c.id === s.layerId)) || layerFor(doc, s.start, s.end)
    if (!layer) return
    s.layerId = layer.id
    const fail = new Set(s.last.filter(c => !c.pass).map(c => c.key))
    // colour (luma / contrast / saturation / cast are coupled: tune them together)
    if (fail.has('luma') || fail.has('std') || fail.has('sat') || fail.has('cast')) {
      colorKnobs(s, layer)
      const kn = s.knobs
      // physical slopes at the current point: +1 stop ≈ ×2 luma (clipped highlights flatten it),
      // contrast and saturation scale what is there
      if (step(kn.get('luma')!, g.luma, r.luma, Math.max(0.06, 0.6 * g.luma * (1 - 0.6 * g.luma)))) s.actions.push(`Exposure → ${kn.get('luma')!.get().toFixed(2)} stops`)
      if (step(kn.get('std')!, g.std, r.std, Math.max(0.03, 0.8 * g.std))) s.actions.push(`Contraste → ${kn.get('std')!.get().toFixed(2)}`)
      if (step(kn.get('sat')!, g.sat, r.sat, Math.max(0.05, 0.7 * g.sat * (1 - 0.5 * g.sat)))) s.actions.push(`Saturación → ${kn.get('sat')!.get().toFixed(2)}`)
      for (let ci = 0; ci < 3; ci++) step(kn.get('cast' + ci)!, g.cast[ci], r.cast[ci], 0.6)
    }
    // camera
    if (fail.has('shake') || fail.has('travel') || fail.has('zoom')) {
      const cam = camOf(s, layer)
      if (cam) {
        const ratio = (want: number, got: number, gain: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, gain * (got > 1e-3 ? Math.max(0.2, Math.min(5, want / got)) : want > 1e-3 ? 3 : 1)))
        // our shake far below the template's: scaling a near-still camera does nothing, so the
        // template's own measured jitter goes on the null's x/y (once), then the gain tunes it
        // the jitter comes from the SAME measurement the comparison uses (reference frames of this
        // scene): integrate its frame-to-frame motion, keep the high-frequency part, add it on top
        const rs = r.samples, ts = allTimes[s.i]
        if (fail.has('shake') && g.shake < 0.4 * r.shake && rs.length >= 4 && !(cam as { injected?: boolean }).injected) {
          const nul = doc.clips.find(c => c.id === cam.nullId)
          const k = W / M_W, n = Math.min(rs.length, ts.length)
          const px: number[] = [0], py: number[] = [0]
          for (let i = 1; i < n; i++) { px.push(px[i - 1] + rs[i].dx * k); py.push(py[i - 1] - rs[i].dy * k) }
          const jx = px.map((v, i) => v - smoothArr(px, 4)[i]), jy = py.map((v, i) => v - smoothArr(py, 4)[i])
          if (nul) for (const [prop, jit] of [['x', jx], ['y', jy]] as const) {
            const tr = (nul.keyframes ??= []).find(q => q.property === prop)
            const baseAt = (t: number) => { const kf = tr?.keyframes ?? []; if (!kf.length) return 0; let j = 0; while (j < kf.length - 1 && kf[j + 1].time <= t) j++; return kf[j].value as number }
            const kf: Keyframe[] = jit.map((v, i) => { const t = Math.max(0, ts[i] - s.start); return { id: uid('kf'), time: +t.toFixed(4), value: +(baseAt(t) + v).toFixed(3), easing: 'linear' as const } })
            if (tr) tr.keyframes = kf; else nul.keyframes.push({ property: prop, keyframes: kf })
            cam.base.set(prop, { t: kf.map(q => q.time), v: kf.map(q => q.value as number) })
          }
          ;(cam as { injected?: boolean }).injected = true
          cam.gS = 1
          s.actions.push('Shake del template copiado (medido cuadro a cuadro)')
        } else if (fail.has('shake')) { cam.gS = ratio(r.shake, g.shake, cam.gS, 0, 10); s.actions.push(`Shake ×${cam.gS.toFixed(2)}`) }
        if (fail.has('travel')) { cam.gT = ratio(r.travel, g.travel, cam.gT, 0, 3); s.actions.push(`Paneo ×${cam.gT.toFixed(2)}`) }
        if (fail.has('zoom') && Math.abs(g.zoom) > 1e-3 && Math.sign(g.zoom) === Math.sign(r.zoom)) { cam.gZ = Math.max(0, Math.min(3, cam.gZ * Math.sqrt(Math.max(0.33, Math.min(3, r.zoom / g.zoom))))); s.actions.push(`Zoom ×${cam.gZ.toFixed(2)}`) }
        applyCam(s)
        if (r.shake > 1.5 && !layer.motionBlur) { layer.motionBlur = true; doc.composition.motionBlur = true; s.actions.push('Motion blur activado') }
      }
    }
    // flashes: same onset, length and strength as the template's
    if (fail.has('flash') || fail.has('flashAt') || fail.has('flashLen')) {
      const fl = flashClips(s)
      const place = (f: Clip, on: number, len: number, peak: number) => {
        f.start = +Math.max(0, on).toFixed(4)
        // full strength for the whole measured length, then a half-frame fade
        const hold = Math.max(0.5 / RATE, len)
        f.duration = +(hold + 0.5 / RATE).toFixed(4)
        f.keyframes = [{ property: 'opacity', keyframes: [
          { id: uid('kf'), time: 0, value: +peak.toFixed(3), easing: 'linear' },
          { id: uid('kf'), time: +hold.toFixed(4), value: +peak.toFixed(3), easing: 'linear' },
          { id: uid('kf'), time: f.duration, value: 0, easing: 'linear' }] }]
      }
      const peakOf = (f: Clip) => (f.keyframes?.find(t => t.property === 'opacity')?.keyframes[0]?.value as number | undefined) ?? 1
      if (r.flashOn >= 0 && !fl.length) {
        let tr = doc.tracks.find(t => t.name === 'Flashes')
        if (!tr) { tr = { id: uid('track'), kind: 'video', name: 'Flashes', locked: false, visible: true, muted: false, height: 40 }; doc.tracks = [tr, ...doc.tracks] }
        const f = { ...makeClipBase(tr.id, 'Flash', 0, 0.1), kind: 'solid', color: '#ffffff', blendMode: 'add', label: 2 } as unknown as Clip
        place(f, r.flashOn, r.flashLen, Math.min(1, r.flashPeak * 1.6))
        doc.clips.push(f)
        s.actions.push(`Flash agregado en ${f.start.toFixed(2)} s (${Math.round(f.duration * 1000)} ms)`)
      } else if (r.flashOn < 0 && fl.length) {
        // the template has no flash here: one that only spills over from the previous shot is cut at the shot start
        for (const f of fl) {
          if (f.start < s.start - 1e-3) { f.duration = +Math.max(1 / RATE, s.start - f.start).toFixed(4); const op = f.keyframes?.find(t => t.property === 'opacity'); if (op) op.keyframes[op.keyframes.length - 1].time = f.duration }
          else doc.clips = doc.clips.filter(c => c !== f)
        }
        s.actions.push('Flash quitado/recortado (el template no tiene)')
      } else if (fl.length && r.flashOn >= 0) {
        const f = fl.reduce((a, b) => Math.abs(b.start - r.flashOn) < Math.abs(a.start - r.flashOn) ? b : a)
        const ratio = g.flashPeak > 0.03 ? Math.max(0.3, Math.min(3, r.flashPeak / g.flashPeak)) : 1
        const peak = Math.max(0.05, Math.min(1, peakOf(f) * ratio))
        place(f, r.flashOn, r.flashLen, peak)
        s.actions.push(`Flash: ${f.start.toFixed(3)} s, ${Math.round(f.duration * 1000)} ms, opacidad ${peak.toFixed(2)}`)
      }
    }
    // look: blur / glow / chromatic aberration
    if (fail.has('blur')) {
      if (r.sharp < g.sharp || s.knobs.has('blur')) {
        if (!s.knobs.has('blur')) {
          const e = fxOf(layer, 'gaussian_blur', 'match', { amount: 0 })
          s.knobs.set('blur', { label: 'Blur', get: () => e.params.amount as number, set: v => { e.params.amount = v }, min: 0, max: 20, maxStep: 4, slope0: -0.25, hist: [] })
        }
        if (step(s.knobs.get('blur')!, Math.log(Math.max(1e-4, g.sharp)), Math.log(r.sharp))) s.actions.push(`Blur → ${s.knobs.get('blur')!.get().toFixed(1)} px`)
      }
    }
    // a NEW glow only when the template clearly has more (contrast changes also move this metric)
    if (fail.has('glow') && (s.knobs.has('glow') || layer.effects?.some(e => e.type === 'glow') || r.glow - g.glow > 2 * Math.max(0.006, 0.35 * r.glow))) {
      if (!s.knobs.has('glow')) {
        const had = layer.effects?.find(e => e.type === 'glow')
        const e = had ?? fxOf(layer, 'glow', 'match', { intensity: 0, threshold: 0.35, radius: 20 })
        // darker footage than the template: a high threshold leaves nothing to glow
        if ((e.params.threshold as number) > 0.4) e.params.threshold = 0.4
        s.knobs.set('glow', { label: 'Glow', get: () => e.params.intensity as number, set: v => { e.params.intensity = v }, min: 0, max: 5, maxStep: 0.8, slope0: 0.02, hist: [] })
      }
      if (step(s.knobs.get('glow')!, g.glow, r.glow)) s.actions.push(`Glow → ${s.knobs.get('glow')!.get().toFixed(2)}`)
    }
    if (fail.has('ca')) {
      if (!s.knobs.has('ca')) {
        const had = layer.effects?.find(e => e.type === 'chromatic_aberration')
        const e = had ?? fxOf(layer, 'chromatic_aberration', 'match', { amount: 0 })
        s.knobs.set('ca', { label: 'Aberración', get: () => e.params.amount as number, set: v => { e.params.amount = v }, min: 0, max: 1, maxStep: 0.3, slope0: 20, hist: [] })
      }
      if (step(s.knobs.get('ca')!, g.ca, r.ca)) s.actions.push(`Aberración cromática → ${s.knobs.get('ca')!.get().toFixed(2)}`)
    }
  }

  // ---- loop (each scene keeps its best pass: a correction never leaves it worse than it was)
  const best = new Map<number, { score: number; checks: Check[]; snap: string; pass: boolean }>()
  const remember = (list: SceneState[]) => {
    const snap = JSON.stringify(doc)
    for (const s of list) {
      if (!s.last) continue
      const sc = score(s.last)
      const b = best.get(s.i)
      if (!b || sc > b.score) best.set(s.i, { score: sc, checks: s.last, snap, pass: s.pass })
    }
  }
  let it = 0
  await measure(scenes, 0)
  remember(scenes)
  for (; it < maxIter; it++) {
    const failing = scenes.filter(s => !s.pass)
    if (!failing.length) break
    const before = JSON.stringify(doc)
    for (const s of failing) { correct(s); s.iterations++ }
    if (JSON.stringify(doc) === before) break // nothing left that a knob can still move
    onProgress(`Corrigiendo ${failing.length} escena(s)…`, 0.08 + 0.9 * (it + 1) / (maxIter + 1))
    await measure(failing, it + 1)
    remember(failing)
  }
  // restore every scene's best pass (its layer, camera null and flashes)
  for (const s of scenes) {
    const b = best.get(s.i)
    if (!b || !s.last || score(s.last) >= b.score) continue
    const snap: ProjectDoc = JSON.parse(b.snap)
    const layer = s.layerId ? snap.clips.find(c => c.id === s.layerId) : null
    if (layer) {
      const ids = new Set([layer.id, ...(layer.parentId ? [layer.parentId] : [])])
      doc.clips = doc.clips.filter(c => !ids.has(c.id))
      doc.clips.push(...snap.clips.filter(c => ids.has(c.id)))
    }
    const inScene = (c: Clip) => c.kind === 'solid' && /flash/i.test(c.name) && c.start < s.end - 0.02 && c.start + c.duration > s.start + 0.5 / RATE
    doc.clips = doc.clips.filter(c => !inScene(c))
    doc.clips.push(...snap.clips.filter(inScene))
    for (const t of snap.tracks) if (!doc.tracks.some(x => x.id === t.id)) doc.tracks.unshift(t)
    s.last = b.checks
    s.pass = b.pass
    s.actions.push(`(se dejó la pasada con mejor puntaje: ${b.score})`)
  }
  void total

  const report: MatchReport = {
    iterations: it,
    passAll: scenes.every(s => s.pass),
    ms: Math.round(performance.now() - t0),
    scenes: scenes.map(s => ({
      i: s.i, start: s.start, end: s.end,
      before: s.before ? score(s.before) : 100, after: s.last ? score(s.last) : 100,
      pass: s.pass, iterations: s.iterations, actions: s.actions,
      metrics: (s.last ?? []).map((c, j) => ({ key: c.key, label: c.label, ref: +c.ref.toFixed(4), before: +(s.before?.[j]?.got ?? c.got).toFixed(4), after: +c.got.toFixed(4), tol: +c.tol.toFixed(4), ok: c.pass })),
    })),
  }
  onProgress('Listo', 1)
  return { doc, report }
}
