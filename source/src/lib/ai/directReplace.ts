/**
 * ANIME STUDIO — "Reemplazo directo"
 *
 * From an analysed template (reference edit) + the user's clips, builds the edit
 * straight in the timeline, the way editors do it by hand:
 *   - shots of the template that show the SAME scene reuse the same clip (repeat detection)
 *   - for every shot the best moment of the clip is picked from its measured motion
 *     (action shots → the most active window, calm shots → the calmest)
 *   - every clip goes in as it is (100 % speed): pre-comps, Twixtor and Time Remap are left to
 *     the user; the template's effects, transitions, camera, flashes and text are copied on top
 * Copy CC (owner/admin): measures the template's colour and matches every clip to it.
 */
import type { AssetMeta, Clip, ProjectDoc, Track, EffectInstance as Effect } from '@/lib/engine/types'
import { createDefaultProject, makeClipBase, uid, defaultLabel } from '@/lib/engine/types'
import { defaultParams } from '@/lib/engine/effects'
import type { EditAnalysis, TemplateSpec } from './editTemplate'
import { buildTemplateProject } from './editTemplate'
import { askClaude } from './aiClient'
import { planVelocity, applyVelocity } from './v2/velocityTransfer'
import { pickWindow, refEnergyNorm } from './v2/windowPick'
import { sceneColorsAll } from './v2/sceneColor'
import { assignClipsByContent } from './v2/clipAssign'
import { gradeFromPairs, matchTemplateScenes, type PairSource, type SceneMatch } from './v2/ccPairs'


export interface DirectReplaceOptions { copyCC?: boolean; ccAmount?: number; reframe?: boolean; track?: boolean; assignByContent?: boolean; findScenes?: boolean; useTrace?: boolean }
export interface DirectReplaceResult { doc: ProjectDoc; warnings: string[]; scenes: number }
type Progress = (phase: string, p: number) => void
/** live step for the "AI building" animation: what was just done, and where (comp time) */
function aiStep(kind: 'analyze' | 'place' | 'fx' | 'camera' | 'speed', say: string, t?: number, dur?: number) {
  try { window.dispatchEvent(new CustomEvent('as-ai-step', { detail: { kind, say, t, dur } })) } catch { /* no window */ }
}
const tcS = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`

// ------------------------------------------------------------------ frame sampling
const srcOf = (a: AssetMeta) => a.proxyUrl || a.url
function openVideo(a: AssetMeta): Promise<HTMLVideoElement> {
  return new Promise((res, rej) => {
    const v = document.createElement('video')
    v.muted = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.playsInline = true
    v.onloadeddata = () => res(v)
    v.onerror = () => rej(new Error(`No se pudo abrir ${a.name}`))
    v.src = srcOf(a)
  })
}
function seekTo(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise(resolve => {
    let done = false
    const fin = () => { if (done) return; done = true; clearTimeout(cap); v.removeEventListener('seeked', fin); resolve() }
    v.addEventListener('seeked', fin)
    const cap = setTimeout(fin, 2500)
    try { v.currentTime = Math.max(0, Math.min((v.duration || t) - 0.01, t)) } catch { fin() }
  })
}
const SW = 48, SH = 27
function grab(v: HTMLVideoElement, ctx: CanvasRenderingContext2D): Uint8ClampedArray {
  ctx.drawImage(v, 0, 0, SW, SH)
  return ctx.getImageData(0, 0, SW, SH).data
}
function smallCtx() {
  const c = document.createElement('canvas'); c.width = SW; c.height = SH
  return c.getContext('2d', { willReadFrequently: true })!
}

// ------------------------------------------------------------------ colour stats
export interface ColorStats { luma: number; std: number; sat: number; cast: [number, number, number] }
function accumulate(px: Uint8ClampedArray, acc: { n: number; l: number; l2: number; s: number; r: number; g: number; b: number }) {
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
    acc.n++; acc.l += l; acc.l2 += l * l; acc.s += mx > 0 ? (mx - mn) / mx : 0
    acc.r += r - l; acc.g += g - l; acc.b += b - l
  }
}
function finish(acc: { n: number; l: number; l2: number; s: number; r: number; g: number; b: number }): ColorStats {
  const n = Math.max(1, acc.n), l = acc.l / n
  return { luma: l, std: Math.sqrt(Math.max(0, acc.l2 / n - l * l)), sat: acc.s / n, cast: [acc.r / n, acc.g / n, acc.b / n] }
}
const newAcc = () => ({ n: 0, l: 0, l2: 0, s: 0, r: 0, g: 0, b: 0 })

/** Effects that bring `from` to the look of `to` (exposure, contrast, saturation, colour cast). */
export function matchColorEffects(from: ColorStats, to: ColorStats, amount = 1): Effect[] {
  const k = Math.max(0, Math.min(1, amount))
  const cl = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
  const fx = (type: string, params: Record<string, number>): Effect => ({ id: uid('fx'), type, enabled: true, params: { ...defaultParams(type), ...params }, paramKeyframes: {} })
  const out: Effect[] = []
  const stops = cl(Math.log2(Math.max(0.02, to.luma) / Math.max(0.02, from.luma)) * k, -2, 2)
  if (Math.abs(stops) > 0.03) out.push(fx('exposure', { stops: +stops.toFixed(2) }))
  const con = cl((to.std / Math.max(0.01, from.std) - 1) * 0.8 * k, -0.8, 0.8)
  if (Math.abs(con) > 0.02) out.push(fx('contrast', { amount: +con.toFixed(2) }))
  const sat = cl((to.sat / Math.max(0.01, from.sat) - 1) * k, -0.9, 0.9)
  if (Math.abs(sat) > 0.02) out.push(fx('saturation', { amount: +sat.toFixed(2) }))
  const cb = [0, 1, 2].map(i => cl((to.cast[i] - from.cast[i]) * k, -0.3, 0.3))
  if (cb.some(v => Math.abs(v) > 0.005)) out.push(fx('color_balance', { red: +cb[0].toFixed(3), green: +cb[1].toFixed(3), blue: +cb[2].toFixed(3) }))
  return out
}

// ------------------------------------------------------------------ Copy CC (colour match)
// What a "CC" is: brightness, contrast, colour cast and saturation of the grade. The reference edit
// shows OTHER scenes than the clip, so copying its exact histogram copies its content (a mostly dark
// edit crushed a bright clip to black, one channel jumped from 0 to 0.7 in a single step). Like
// Lumetri's Color Match, the clip gets the reference's mean and spread per channel (limited), plus
// its saturation; fades to black, white flashes and black bars of the reference are left out.
const HW = 96, HH = 54
interface Hist { px: Uint8ClampedArray[]; mean: number[]; std: number[]; chroma: number }
function loadImage(a: AssetMeta): Promise<HTMLImageElement> {
  return new Promise((res, rej) => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => res(im); im.onerror = () => rej(new Error(`No se pudo abrir ${a.name}`)); im.src = srcOf(a) })
}
const frameLuma = (d: Uint8ClampedArray) => { let s = 0; for (let i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; return s / (d.length / 4) / 255 }
/** pixels of the picture area (rows of letterbox / pillarbox bars are skipped) */
function contentPixels(d: Uint8ClampedArray, w: number, h: number): Uint8ClampedArray {
  const rowDark = (y: number) => { let m = 0; for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; m = Math.max(m, d[i], d[i + 1], d[i + 2]) } return m < 14 }
  const colDark = (x: number) => { let m = 0; for (let y = 0; y < h; y++) { const i = (y * w + x) * 4; m = Math.max(m, d[i], d[i + 1], d[i + 2]) } return m < 14 }
  let y0 = 0, y1 = h - 1, x0 = 0, x1 = w - 1
  while (y0 < h / 3 && rowDark(y0)) y0++
  while (y1 > h * 2 / 3 && rowDark(y1)) y1--
  while (x0 < w / 3 && colDark(x0)) x0++
  while (x1 > w * 2 / 3 && colDark(x1)) x1--
  if (y0 === 0 && y1 === h - 1 && x0 === 0 && x1 === w - 1) return d
  const out: number[] = []
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = (y * w + x) * 4; out.push(d[i], d[i + 1], d[i + 2], 255) }
  return new Uint8ClampedArray(out)
}
function statsOf(px: Uint8ClampedArray[], sat = 1): { mean: number[]; std: number[]; chroma: number } {
  const m = [0, 0, 0], m2 = [0, 0, 0]; let n = 0, chroma = 0
  for (const d of px) for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255, l = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const v = [r, g, b].map(x => Math.max(0, Math.min(1, l + (x - l) * sat)))
    for (let c = 0; c < 3; c++) { m[c] += v[c]; m2[c] += v[c] * v[c] }
    chroma += Math.max(v[0], v[1], v[2]) - Math.min(v[0], v[1], v[2]); n++
  }
  n = Math.max(1, n)
  return { mean: m.map(x => x / n), std: m2.map((x, c) => Math.sqrt(Math.max(0, x / n - (m[c] / n) ** 2))), chroma: chroma / n }
}
/** Colour of an asset between t0 and t1 (whole asset when t1 <= t0). */
async function sampleHist(a: AssetMeta, t0: number, t1: number, frames: number): Promise<Hist> {
  const c = document.createElement('canvas'); c.width = HW; c.height = HH
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  const px: Uint8ClampedArray[] = []
  const read = () => contentPixels(ctx.getImageData(0, 0, HW, HH).data, HW, HH)
  if (a.kind === 'image') { ctx.drawImage(await loadImage(a), 0, 0, HW, HH); px.push(read()) } else {
    const v = await openVideo(a)
    const dur = a.duration || v.duration || 1
    let a0 = Math.max(0, t0), a1 = Math.min(dur, t1)
    if (a1 - a0 < 0.05) { a0 = 0; a1 = dur }
    for (let i = 0; i < frames; i++) {
      await seekTo(v, a0 + (i + 0.5) * (a1 - a0) / frames)
      ctx.drawImage(v, 0, 0, HW, HH)
      px.push(read())
    }
    v.removeAttribute('src'); v.load()
  }
  // fades to black and white flashes are transitions, not the grade
  const kept = px.filter(d => { const l = frameLuma(d); return l > 0.05 && l < 0.92 })
  const use = kept.length >= Math.max(1, Math.ceil(px.length / 4)) ? kept : px
  return { px: use, ...statsOf(use) }
}
const clampN = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
/** the Copy CC effect for one clip: saturation, then one straight tone line per channel that gives
 *  it the reference's average and contrast (limited so different content can't wreck it) */
export function colorMatchEffect(from: Hist, to: Hist, amount = 1): Effect {
  const lines = (sat: number) => {
    const f = statsOf(from.px, sat) // the clip after the saturation step
    return [0, 1, 2].map(ch => {
      const gain = clampN(to.std[ch] / Math.max(0.02, f.std[ch]), 0.6, 1.6)
      const shift = clampN(to.mean[ch] - f.mean[ch], -0.3, 0.3)
      const mu = f.mean[ch]
      return Array.from({ length: 9 }, (_, k) => {
        let y = mu + shift + (k / 8 - mu) * gain
        // soft shoulder / toe instead of hard clipping at 0 and 1
        if (y > 0.9) y = 0.9 + 0.1 * Math.tanh((y - 0.9) / 0.1)
        if (y < 0.06) y = 0.06 * Math.exp((y - 0.06) / 0.06)
        return clampN(y, 0, 1)
      })
    })
  }
  const at = (pts: number[], x: number) => { const t = clampN(x, 0, 1) * 8, i = Math.min(7, Math.floor(t)); return pts[i] + (pts[i + 1] - pts[i]) * (t - i) }
  const chromaAfter = (sat: number, cv: number[][]) => {
    let c = 0, n = 0
    for (const d of from.px) for (let i = 0; i < d.length; i += 4) {
      const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255, l = 0.2126 * r + 0.7152 * g + 0.0722 * b
      const v = [r, g, b].map((x, ch) => at(cv[ch], clampN(l + (x - l) * sat, 0, 1)))
      c += Math.max(v[0], v[1], v[2]) - Math.min(v[0], v[1], v[2]); n++
    }
    return n ? c / n : 0
  }
  // saturation and the per-channel contrast both change chroma: settle the saturation in 3 steps
  let sat = from.chroma > 0.01 ? clampN(to.chroma / from.chroma, 0.45, 1.8) : 1
  let cv = lines(sat)
  for (let it = 0; it < 3 && to.chroma > 0.01; it++) {
    const now = chromaAfter(sat, cv)
    if (now < 0.005 || Math.abs(now / to.chroma - 1) < 0.03) break
    sat = clampN(sat * to.chroma / now, 0.35, 2)
    cv = lines(sat)
  }
  const params: Record<string, number> = { ...defaultParams('sx_color_match'), sat: +sat.toFixed(3), mix: clampN(amount, 0, 1) }
  cv.forEach((pts, ch) => pts.forEach((v, k) => { params['rgb'[ch] + k] = +v.toFixed(4) }))
  return { id: uid('fx'), type: 'sx_color_match', enabled: true, params, paramKeyframes: {} }
}
/** the reference edit's colour (whole edit) */
export const referenceHist = (ref: AssetMeta) => sampleHist(ref, 0, 0, 48)
/** a clip's colour over the part of its source the layer shows */
async function layerHist(c: Clip, asset: AssetMeta): Promise<Hist> {
  const inP = (c as { inPoint?: number }).inPoint ?? 0
  const span = c.duration * Math.max(0.05, Math.abs(c.speed || 1))
  return sampleHist(asset, inP, inP + span, 12)
}

// ------------------------------------------------------------------ clip profile
interface ClipProfile { asset: AssetMeta; step: number; energy: number[]; color: ColorStats; colorAt: (t0: number, t1: number) => ColorStats }
async function profileClip(a: AssetMeta, onP: (p: number) => void): Promise<ClipProfile> {
  if (a.kind === 'image') {
    const flat: ColorStats = { luma: 0.5, std: 0.2, sat: 0.4, cast: [0, 0, 0] }
    return { asset: a, step: 1, energy: [0], color: flat, colorAt: () => flat }
  }
  const v = await openVideo(a)
  const dur = a.duration || v.duration || 1
  const n = Math.max(4, Math.min(160, Math.round(dur * 4)))
  const step = dur / n
  const ctx = smallCtx()
  const energy: number[] = []
  const frames: ColorStats[] = []
  const all = newAcc()
  let prev: Uint8ClampedArray | null = null
  for (let i = 0; i < n; i++) {
    await seekTo(v, i * step + step / 2)
    const px = grab(v, ctx)
    const acc = newAcc(); accumulate(px, acc); accumulate(px, all)
    frames.push(finish(acc))
    let e = 0
    if (prev) for (let j = 0; j < px.length; j += 4) e += Math.abs(px[j + 1] - prev[j + 1])
    energy.push(prev ? e / (SW * SH) : 0)
    prev = new Uint8ClampedArray(px)
    if (i % 8 === 0) onP(i / n)
  }
  if (energy.length > 1) energy[0] = energy[1]
  v.removeAttribute('src'); v.load()
  const colorAt = (t0: number, t1: number) => {
    const i0 = Math.max(0, Math.floor(t0 / step)), i1 = Math.min(frames.length - 1, Math.ceil(t1 / step))
    const sel = frames.slice(i0, Math.max(i0 + 1, i1 + 1))
    const m = (f: (c: ColorStats) => number) => sel.reduce((s, c) => s + f(c), 0) / sel.length
    return { luma: m(c => c.luma), std: m(c => c.std), sat: m(c => c.sat), cast: [m(c => c.cast[0]), m(c => c.cast[1]), m(c => c.cast[2])] as [number, number, number] }
  }
  return { asset: a, step, energy, color: finish(all), colorAt }
}

// ------------------------------------------------------------------ repeat detection
async function decodeSig(jpeg: string): Promise<Float32Array | null> {
  try {
    const blob = await (await fetch(`data:image/jpeg;base64,${jpeg}`)).blob()
    const bmp = await createImageBitmap(blob)
    const c = document.createElement('canvas'); c.width = 16; c.height = 9
    const ctx = c.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(bmp, 0, 0, 16, 9)
    const d = ctx.getImageData(0, 0, 16, 9).data
    const out = new Float32Array(16 * 9 * 3)
    let mean = 0
    for (let i = 0, j = 0; i < d.length; i += 4, j += 3) { out[j] = d[i] / 255; out[j + 1] = d[i + 1] / 255; out[j + 2] = d[i + 2] / 255; mean += out[j] + out[j + 1] + out[j + 2] }
    mean /= out.length
    for (let j = 0; j < out.length; j++) out[j] -= mean // brightness-independent (flashes / grades)
    return out
  } catch { return null }
}
/** group index per shot: shots that show the same scene share a group */
async function sceneGroups(a: EditAnalysis): Promise<number[]> {
  const n = a.segments.length
  const sig: (Float32Array | null)[] = []
  for (let k = 0; k < n; k++) {
    const f = a.frames?.find(x => x.seg === k && x.pos === 'mid') ?? a.frames?.find(x => x.seg === k)
    sig.push(f ? await decodeSig(f.jpeg) : null)
  }
  const groups: number[] = new Array(n).fill(-1)
  let g = 0
  for (let k = 0; k < n; k++) {
    if (groups[k] >= 0) continue
    groups[k] = g
    const s = sig[k]
    if (s) for (let j = k + 1; j < n; j++) {
      const t = sig[j]
      if (!t || groups[j] >= 0) continue
      let d = 0
      for (let i = 0; i < s.length; i++) d += Math.abs(s[i] - t[i])
      if (d / s.length < 0.045) groups[j] = g
    }
    g++
  }
  return groups
}

// ------------------------------------------------------------------ auto reframe
function grabJpeg(v: HTMLVideoElement): { b64: string; px: Uint8ClampedArray; w: number; h: number } {
  const k = Math.min(1, 512 / Math.max(v.videoWidth || 512, v.videoHeight || 288))
  const c = document.createElement('canvas'); c.width = Math.max(16, Math.round((v.videoWidth || 512) * k)); c.height = Math.max(16, Math.round((v.videoHeight || 288) * k))
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(v, 0, 0, c.width, c.height)
  return { b64: c.toDataURL('image/jpeg', 0.8).split(',')[1], px: ctx.getImageData(0, 0, c.width, c.height).data, w: c.width, h: c.height }
}
/** fallback without AI: centre of detail (edges) weighted toward the middle — anime characters carry most line detail */
function saliencyCenter(px: Uint8ClampedArray, w: number, h: number): { x: number; y: number } {
  let sx = 0, sy = 0, sw = 0
  for (let y = 1; y < h - 1; y += 2) for (let x = 1; x < w - 1; x += 2) {
    const i = (y * w + x) * 4
    const g = Math.abs(px[i + 1] - px[i + 5]) + Math.abs(px[i + 1] - px[i + 1 + w * 4])
    const sat = Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2])
    const bias = 1 - 0.6 * Math.abs(x / w - 0.5)
    const wt = (g + sat * 0.3) * bias
    sx += x * wt; sy += y * wt; sw += wt
  }
  return sw > 0 ? { x: sx / sw / w, y: sy / sw / h } : { x: 0.5, y: 0.5 }
}
/** where the character is in the chosen window of the clip: [{t (src s), x, y}] normalised 0..1 */
async function locateCharacter(a: AssetMeta, t0: number, t1: number): Promise<{ t: number; x: number; y: number }[]> {
  const v = await openVideo(a)
  const times = [t0 + 0.02, (t0 + t1) / 2, Math.max(t0, t1 - 0.04)]
  const shots: { t: number; b64: string; fb: { x: number; y: number } }[] = []
  for (const t of times) { await seekTo(v, t); const g = grabJpeg(v); shots.push({ t, b64: g.b64, fb: saliencyCenter(g.px, g.w, g.h) }) }
  v.removeAttribute('src'); v.load()
  try {
    const content = [
      { type: 'text', text: `${shots.length} frames of one anime clip. For EACH frame give the bounding box of the main character (the person/character the shot is about; prefer the face/upper body if visible). Coordinates normalised 0..1 (x right, y down). JSON only: {"frames":[{"box":[x0,y0,x1,y1]}|{"box":null}]}` },
      ...shots.map(s => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: s.b64 } })),
    ]
    const raw = await askClaude({ kind: 'chat', system: 'You are a precise visual locator for an auto-reframe tool. Output strict JSON only.', messages: [{ role: 'user', content: content as never }], maxTokens: 400 })
    const m = raw.match(/\{[\s\S]*\}/)
    const parsed = m ? JSON.parse(m[0]) as { frames?: { box?: number[] | null }[] } : null
    return shots.map((s, i) => {
      const b = parsed?.frames?.[i]?.box
      if (Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1]) {
        // faces sit in the upper part of the box: aim a bit above the box centre
        return { t: s.t, x: (b[0] + b[2]) / 2, y: b[1] + (b[3] - b[1]) * 0.4 }
      }
      return { t: s.t, ...s.fb }
    })
  } catch {
    return shots.map(s => ({ t: s.t, ...s.fb }))
  }
}
const sizeCache = new Map<string, [number, number]>()
/** real pixel size of a clip (metadata can be missing or rotated, e.g. phone videos) */
async function realSize(a: AssetMeta): Promise<[number, number]> {
  const c = sizeCache.get(a.id); if (c) return c
  let r: [number, number] = [a.width || 0, a.height || 0]
  try {
    if (a.kind === 'image') {
      const im = new Image(); im.crossOrigin = 'anonymous'; im.src = srcOf(a); await im.decode(); r = [im.naturalWidth, im.naturalHeight]
    } else {
      const v = await openVideo(a); if (v.videoWidth) r = [v.videoWidth, v.videoHeight]; v.removeAttribute('src'); v.load()
    }
  } catch { /* keep metadata */ }
  sizeCache.set(a.id, r)
  return r
}
async function locateInImage(a: AssetMeta): Promise<{ t: number; x: number; y: number }[]> {
  const im = new Image(); im.crossOrigin = 'anonymous'; im.src = srcOf(a); await im.decode()
  const k = Math.min(1, 512 / Math.max(im.naturalWidth, im.naturalHeight))
  const c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k)
  const ctx = c.getContext('2d', { willReadFrequently: true })!; ctx.drawImage(im, 0, 0, c.width, c.height)
  return [{ t: 0, ...saliencyCenter(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height) }]
}
/** Cover-fill the comp and keep the character in frame (scale + x/y keys). */
export function reframeLayer(layer: Clip, sw: number, sh: number, W: number, H: number, pts: { t: number; x: number; y: number }[], src0: number, srcLen: number, len: number) {
  const contain = Math.min(W / sw, H / sh), cover = Math.max(W / sw, H / sh)
  const sc = cover / contain
  if (sc < 1.02) return
  const cw = sw * cover, ch = sh * cover
  const mx = Math.max(0, (cw - W) / 2), my = Math.max(0, (ch - H) / 2)
  const cl = (v: number, m: number) => Math.max(-m, Math.min(m, v))
  const X = pts.map(p => Math.round(cl((0.5 - p.x) * cw, mx)))
  const Y = pts.map(p => Math.round(cl((p.y - 0.5) * ch, my)))
  layer.scale = +sc.toFixed(4)
  const moving = Math.max(...X) - Math.min(...X) > W * 0.06 || Math.max(...Y) - Math.min(...Y) > H * 0.06
  if (!moving) { layer.x = Math.round(X.reduce((a, b) => a + b, 0) / X.length); layer.y = Math.round(Y.reduce((a, b) => a + b, 0) / Y.length); return }
  // follow the character across the shot (source time → layer time, proportional)
  const tl = (t: number) => Math.max(0, Math.min(len, ((t - src0) / Math.max(1e-3, srcLen)) * len))
  layer.keyframes = [...layer.keyframes.filter(k => k.property !== 'x' && k.property !== 'y'),
    { property: 'x', keyframes: pts.map((p, i) => ({ id: uid('kf'), time: +tl(p.t).toFixed(3), value: X[i], easing: 'easeInOut' as const })) },
    { property: 'y', keyframes: pts.map((p, i) => ({ id: uid('kf'), time: +tl(p.t).toFixed(3), value: Y[i], easing: 'easeInOut' as const })) }]
}

/** The framing the editor used for a shot found in the clip: cover-fill × their zoom, centred where they centred. */
export function frameLikeEditor(layer: Clip, sw: number, sh: number, W: number, H: number, m: { cx: number; cy: number; zoom: number }) {
  const contain = Math.min(W / sw, H / sh), cover = Math.max(W / sw, H / sh)
  const zoom = Math.max(1, Math.min(2.5, m.zoom))
  const cw = sw * cover * zoom, ch = sh * cover * zoom
  const mx = Math.max(0, (cw - W) / 2), my = Math.max(0, (ch - H) / 2)
  const cl = (v: number, lim: number) => Math.max(-lim, Math.min(lim, v))
  const sc = (cover / contain) * zoom
  if (sc < 1.02) return
  layer.scale = +sc.toFixed(4)
  layer.x = Math.round(cl((0.5 - m.cx) * cw, mx))
  layer.y = Math.round(cl((m.cy - 0.5) * ch, my))
}

// ------------------------------------------------------------------ coverage
type KeyTrack = { property: string; keyframes: { time: number; value: number }[] }
function evalKeys(tracks: KeyTrack[], prop: string, t: number, dflt: number): number {
  const k = tracks.find(x => x.property === prop)?.keyframes
  if (!k?.length) return dflt
  if (t <= k[0].time) return k[0].value
  for (let i = 1; i < k.length; i++) if (t <= k[i].time) { const u = (t - k[i - 1].time) / Math.max(1e-6, k[i].time - k[i - 1].time); return k[i - 1].value + u * (k[i].value - k[i - 1].value) }
  return k[k.length - 1].value
}
const MAX_OVERSCAN = 1.2
/** The same camera move, `amt` as strong (zoom in log scale; pan and turn linear). */
function softenCamera<T extends KeyTrack>(cam: T[], amt: number): T[] {
  return cam.map(tr => ({ ...tr, keyframes: tr.keyframes.map(k => ({ ...k, value: +(tr.property === 'scale' ? Math.exp(Math.log(Math.max(0.05, k.value)) * amt) : k.value * amt).toFixed(4) })) }))
}
/**
 * Extra scale a layer needs so that, moved / zoomed / turned by the camera null it is parented
 * to, its picture still covers the whole frame at every key (the editor's overscan: no black
 * corners). 1 when it already covers, or when it never covered (letterboxed on purpose).
 */
export function coverScale(cam: KeyTrack[], layer: Clip, half: [number, number], W: number, H: number): number {
  const sc = layer.scale ?? 1
  const own = (layer.keyframes ?? []) as unknown as KeyTrack[]
  const times = new Set<number>([0, layer.duration])
  for (const tr of [...cam, ...own]) for (const k of tr.keyframes) times.add(k.time)
  const need = (t: number, withCam: boolean) => {
    const cx = evalKeys(own, 'x', t, layer.x ?? 0), cy = evalKeys(own, 'y', t, layer.y ?? 0)
    const hx = half[0] * sc, hy = half[1] * sc
    const nx = withCam ? evalKeys(cam, 'x', t, 0) : 0, ny = withCam ? evalKeys(cam, 'y', t, 0) : 0
    const ns = withCam ? Math.max(0.05, evalKeys(cam, 'scale', t, 1)) : 1, nr = withCam ? evalKeys(cam, 'rotation', t, 0) * Math.PI / 180 : 0
    const c = Math.cos(nr), s = Math.sin(nr)
    let k = 0
    for (const [px, py] of [[-W / 2, -H / 2], [W / 2, -H / 2], [-W / 2, H / 2], [W / 2, H / 2]]) {
      // the frame corner in the null's space (translation before or after the turn: the worse of the two)
      for (const [ux, uy] of [[(px - nx), (py - ny)], [px, py]]) {
        let qx = (c * ux + s * uy) / ns, qy = (-s * ux + c * uy) / ns
        if (ux === px && uy === py && withCam) { qx -= nx; qy -= ny }
        k = Math.max(k, Math.abs(qx - cx) / hx, Math.abs(qy - cy) / hy)
      }
    }
    return k
  }
  let still = 0, moved = 0
  for (const t of times) { still = Math.max(still, need(t, false)); moved = Math.max(moved, need(t, true)) }
  if (still > 1.02) return 1
  return Math.max(1, moved)
}

const clamp01s = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

// ------------------------------------------------------------------ main
export async function directReplace(
  spec: TemplateSpec, a: EditAnalysis, ref: AssetMeta, clips: AssetMeta[], opts: DirectReplaceOptions, onProgress: Progress,
): Promise<DirectReplaceResult> {
  const warnings: string[] = []
  if (!clips.length) throw new Error('Importá tus clips primero.')
  onProgress('Buscando escenas repetidas en el template…', 0.02)
  const groups = await sceneGroups(a)
  const nScenes = Math.max(0, ...groups) + 1
  if (clips.length < nScenes) warnings.push(`El template usa ${nScenes} escenas y subiste ${clips.length} clips: algunos clips se repiten.`)

  // which clip goes in which scene: by content (the AI sees scenes + clips), else upload order
  let clipOfGroup: number[] = Array.from({ length: nScenes }, (_, g) => g % clips.length)
  if (opts.assignByContent !== false) {
    onProgress('Eligiendo qué clip va en cada escena…', 0.04)
    aiStep('analyze', 'Mirando tus clips para elegir cuál va en cada escena')
    const r = await assignClipsByContent(a, spec, groups, clips, srcOf).catch(() => null)
    if (r) { clipOfGroup = r.map; if (r.why) warnings.push(`Clips elegidos por contenido: ${r.why}`) }
  }
  // the template's own shots found in the user's clips (same anime): exact clip, moment and
  // framing per shot, and the editor's CC measured from original/edited pairs (trace.moe looks
  // up the shots the clips don't have, for the CC only)
  const matchOfSeg: (SceneMatch | null)[] = a.segments.map(() => null)
  let pairGrade: Effect | null = null
  if (opts.findScenes !== false) {
    aiStep('analyze', 'Buscando las escenas del template en tus clips (mismo momento, mismo encuadre, CC exacto)')
    const times = a.segments.map(sg => sg.start + (sg.end - sg.start) * 0.5)
    const m = await matchTemplateScenes(ref, times, clips, (ph, p) => onProgress(ph, 0.04 + 0.04 * p), { useTrace: !!opts.copyCC && opts.useTrace !== false }).catch(e => { warnings.push(`Búsqueda de escenas falló: ${(e as Error).message}`); return null })
    if (m) {
      m.scenes.forEach((sc, k) => { matchOfSeg[k] = sc })
      // a scene group goes to the clip most of its shots were found in
      for (let g = 0; g < nScenes; g++) {
        const votes = new Map<number, number>()
        a.segments.forEach((_, k) => { const sc = matchOfSeg[k]; if (groups[k] !== g || !sc) return; const ci = clips.findIndex(c => c.id === sc.asset.id); if (ci >= 0) votes.set(ci, (votes.get(ci) ?? 0) + sc.score) })
        const best = [...votes].sort((x, y) => y[1] - x[1])[0]
        if (best) clipOfGroup[g] = best[0]
      }
      const found = m.scenes.filter(Boolean).length
      if (found) warnings.push(`Encontré ${found} de ${a.segments.length} escenas del template en tus clips: uso el mismo momento y encuadre.`)
      if (m.anime.length) warnings.push(`trace.moe: el template usa ${m.anime.slice(0, 3).join(', ')}.`)
      if (m.effect && (m.error ?? 1) < (m.errorBefore ?? 0) * 0.85) {
        pairGrade = { ...m.effect, params: { ...m.effect.params, mix: Math.min(1, Math.max(0, opts.ccAmount ?? 1)) } }
        warnings.push(`CC del editor medido exacto con ${m.pairs.length} escena(s) original(es).`)
      }
      for (const n of m.notes) if (!warnings.includes(n)) warnings.push(n)
    }
  }
  // profile the clips that will be used
  const usedIdx = [...new Set(clipOfGroup)]
  if (clips.length > nScenes) warnings.push(`Subiste ${clips.length} clips y el template usa ${nScenes} escenas: no se usaron ${clips.filter((_, i) => !usedIdx.includes(i)).map(c => c.name).join(', ')}.`)
  const used = usedIdx.map(i => clips[i])
  const profOf = new Map<number, ClipProfile>()
  const prof: ClipProfile[] = []
  for (let i = 0; i < used.length; i++) {
    onProgress(`Analizando ${used[i].name} (${i + 1}/${used.length})…`, 0.08 + 0.7 * (i / used.length))
    aiStep('analyze', `Buscando el mejor momento de “${used[i].name.slice(0, 26)}”`)
    prof.push(await profileClip(used[i], p => onProgress(`Analizando ${used[i].name} (${i + 1}/${used.length})…`, 0.08 + 0.7 * ((i + p) / used.length))))
    profOf.set(usedIdx[i], prof[i])
  }
  const refColor = opts.copyCC && !pairGrade ? (onProgress('Midiendo el color del template…', 0.8), await referenceHist(ref)) : null
  // the look of each reference shot (grade, contrast, blacks) comes from its own frames
  const sceneCols = await sceneColorsAll(a).catch(() => [] as (ColorStats | null)[])

  // ---- doc
  onProgress('Armando el timeline…', 0.9)
  const doc = createDefaultProject(`${spec.name} · Reemplazo directo`)
  const W = Math.max(16, Math.round(a.width / 2) * 2), H = Math.max(16, Math.round(a.height / 2) * 2)
  // 60 fps comp: the user's Twixtor / interpolated slow-mo can be as fluid as the screen
  const fps = Math.max(60, Math.round(a.fps) || 30)
  doc.composition = { width: W, height: H, fps, duration: a.duration, background: '#000000' }
  const tr = (kind: Track['kind'], name: string, height = 56): Track => ({ id: uid('track'), kind, name, locked: false, visible: true, muted: false, height })
  const tClips = tr('video', 'Clips', 64), tMusic = tr('audio', 'Music', 56)
  doc.tracks = [tClips, tMusic]
  doc.assets = [ref, ...clips.filter(c => c.id !== ref.id)]
  doc.bpm = a.bpm; doc.beats = a.beats
  doc.markers = a.cuts.map(c => ({ id: uid('mk'), time: c, label: 'cut', color: '#8b5cf6' }))
  doc.clips.push({ ...makeClipBase(tMusic.id, `${ref.name} (music)`, 0, a.duration), kind: 'audio', assetId: ref.id, inPoint: 0, fadeIn: 0, fadeOut: 0, volume: 1, label: defaultLabel('audio') } as Clip)
  doc.precomps = []

  // template energy: which shots are "action"
  const windowOf = new Map<number, number>()    // scene group → chosen in-point
  const usedWin = new Map<string, [number, number][]>()
  const reframeJobs: { layer: Clip; asset: AssetMeta; g: number; src0: number; srcLen: number; len: number; match: SceneMatch | null }[] = []
  const layerOf = new Map<number, Clip>() // template shot → our layer
  const ccJobs: { layer: Clip; asset: AssetMeta; src0: number; srcLen: number }[] = []

  a.segments.forEach((seg, k) => {
    const s = spec.segments[k]
    const g = groups[k]
    const p = profOf.get(clipOfGroup[g]) ?? prof[g % prof.length]
    const asset = p.asset
    const len = Math.max(1 / fps, seg.end - seg.start)
    const plan = planVelocity(a, k, s)
    const srcLen = Math.max(0.05, Math.min(len * plan.sourceFactor, (asset.duration || len) - 0.02))

    // ---- best moment (once per scene: repeated shots reuse it, like the template)
    let src0 = windowOf.get(g)
    // the shot was found in this very clip: the editor's moment (the frame sampled at the shot's
    // middle lands at the middle of the source window)
    const match = matchOfSeg[k]?.asset.id === asset.id ? matchOfSeg[k] : null
    if (src0 === undefined && match && asset.kind === 'video') {
      src0 = +clamp01s(match.t - srcLen / 2, 0, Math.max(0, (asset.duration || srcLen) - srcLen)).toFixed(3)
      windowOf.set(g, src0)
      usedWin.set(asset.id, [...(usedWin.get(asset.id) ?? []), [src0, src0 + srcLen]])
    }
    if (src0 === undefined) {
      const taken = usedWin.get(asset.id) ?? []
      src0 = asset.kind === 'video' ? pickWindow({ ...p, duration: asset.duration || srcLen }, srcLen, refEnergyNorm(a, k), taken) : 0
      windowOf.set(g, src0)
      usedWin.set(asset.id, [...taken, [src0, src0 + srcLen]])
    }

    const base = makeClipBase(tClips.id, asset.name, seg.start, len)
    const layer: Clip = asset.kind === 'image'
      ? { ...base, kind: 'image', assetId: asset.id, label: defaultLabel('image') } as Clip
      : { ...base, kind: 'video', assetId: asset.id, inPoint: src0, tracking: null, trackingTarget: null, timeRemap: null, label: defaultLabel('video') } as unknown as Clip
    reframeJobs.push({ layer, asset, g, src0, srcLen, len, match }) // any resolution: decided below from the REAL frame size
    for (const n of applyVelocity(layer, plan, asset.fps || a.fps || 30)) aiStep('speed', `${plan.note} · ${n}`, seg.start, a.duration)
    const sc = sceneCols[k]
    if (pairGrade) layer.effects = [...(layer.effects ?? []), { ...pairGrade, id: uid('fx'), cc: true } as Effect]
    else if (sc && !refColor) layer.effects = [...(layer.effects ?? []), ...matchColorEffects(p.colorAt(src0, src0 + srcLen), sc, opts.ccAmount ?? 0.9)]
    if (refColor) ccJobs.push({ layer, asset, src0, srcLen })
    // the template's music is the only audio: the clips' own sound muddies it
    layer.muted = true
    doc.clips.push(layer)
    aiStep(layer.kind === 'precomp' ? 'speed' : 'place', layer.kind === 'precomp' ? `${layer.name}: Twixtor + Time Remap en ${tcS(seg.start)}` : `“${asset.name.slice(0, 24)}” → ${tcS(seg.start)}`, seg.start, a.duration)
    layerOf.set(k, layer)
  })
  // ---- Copy CC: each layer's own source range against the template's colour
  if (refColor) {
    const histOf = new Map<string, Hist>()
    for (let i = 0; i < ccJobs.length; i++) {
      const j = ccJobs[i]
      onProgress(`Copy CC: igualando ${j.asset.name.slice(0, 24)} (${i + 1}/${ccJobs.length})…`, 0.86 + 0.04 * (i / ccJobs.length))
      const key = `${j.asset.id}@${j.src0.toFixed(2)}`
      try {
        const h = histOf.get(key) ?? await sampleHist(j.asset, j.src0, j.src0 + j.srcLen, 8)
        histOf.set(key, h)
        j.layer.effects = [...(j.layer.effects ?? []), { ...colorMatchEffect(h, refColor, opts.ccAmount ?? 1), cc: true } as Effect]
      } catch { /* clip couldn't be read: left ungraded */ }
    }
  }
  // ---- auto reframe: vertical edit + horizontal clips (or the other way) → follow the character
  // half size (comp px) of the picture each layer shows, around the layer's position: what has
  // to keep covering the frame when the template's camera moves the layer
  const contentHalf = new Map<string, [number, number]>()
  for (const j of reframeJobs) {
    const [sw, sh] = await realSize(j.asset)
    if (!sw || !sh) continue
    const contain = Math.min(W / sw, H / sh)
    contentHalf.set(j.layer.id, [sw * contain / 2, sh * contain / 2])
  }
  if (opts.reframe !== false && reframeJobs.length) {
    const found = new Map<string, { t: number; x: number; y: number }[]>() // scene+window → points (repeats reuse them)
    for (let i = 0; i < reframeJobs.length; i++) {
      const j = reframeJobs[i]
      const [sw, sh] = await realSize(j.asset)
      // found in the clip: the editor's exact crop (centre + zoom), whatever the shapes
      if (sw && sh && j.match) { frameLikeEditor(j.layer, sw, sh, W, H, j.match); continue }
      if (!sw || !sh || Math.abs(sw / sh - W / H) / (W / H) < 0.03) continue // same shape: it already fills the frame
      onProgress(`Detectando personajes (${i + 1}/${reframeJobs.length})…`, 0.9 + 0.09 * (i / reframeJobs.length))
      aiStep('camera', `Encuadrando al personaje en ${tcS(j.layer.start)}`, j.layer.start, a.duration)
      const key = `${j.asset.id}:${j.src0}:${j.srcLen.toFixed(2)}`
      let pts = found.get(key)
      // found in the clip: the editor's own framing
      if (!pts && j.match) { pts = [{ t: j.src0, x: j.match.cx, y: j.match.cy }]; found.set(key, pts) }
      if (!pts && opts.track === false) { pts = [{ t: j.src0, x: 0.5, y: 0.5 }]; found.set(key, pts) }
      if (!pts) { pts = await (j.asset.kind === 'image' ? locateInImage(j.asset) : locateCharacter(j.asset, j.src0, j.src0 + j.srcLen)).catch(() => [{ t: j.src0, x: 0.5, y: 0.5 }]); found.set(key, pts) }
      reframeLayer(j.layer, sw, sh, W, H, pts, j.src0, j.srcLen, j.len)
    }
  }
  // ---- copy EVERYTHING else of the template: adjustment layers (global look), flashes, texts,
  // per-shot effects, measured camera moves / shakes / zooms (on a null the clip is parented to,
  // so they stack on top of the auto-reframe)
  try {
    const tpl = buildTemplateProject(spec, a, ref)
    const keep = tpl.tracks.filter(t => t.kind !== 'audio' && !tpl.clips.some(c => c.trackId === t.id && c.templateSlot))
    doc.tracks = [...keep, ...doc.tracks]
    for (const c of tpl.clips) if (keep.some(t => t.id === c.trackId)) doc.clips.push(c)
    const tCam = tr('video', 'Cámara (template)', 36)
    let camUsed = false
    // the template's motion blur (shakes are blurred along the move) and its shutter
    if (tpl.composition.motionBlur) { doc.composition.motionBlur = true; if (tpl.composition.shutterAngle) doc.composition.shutterAngle = tpl.composition.shutterAngle }
    for (const slot of tpl.clips.filter(c => c.templateSlot)) {
      const layer = layerOf.get(slot.templateSlot!.index)
      if (!layer) continue
      // dissolves: the template lengthens its shots around the cut (the incoming one starts
      // earlier and fades in over the outgoing one, which keeps playing): same here, from
      // earlier frames of the clip so the cut still lands on the chosen moment
      const lead = layer.start - slot.start
      if (Math.abs(lead) > 1e-4 || Math.abs(slot.start + slot.duration - layer.start - layer.duration) > 1e-4) {
        if (layer.kind === 'video') (layer as unknown as { inPoint: number }).inPoint = Math.max(0, +((layer as unknown as { inPoint: number }).inPoint - lead).toFixed(4))
        layer.start = slot.start; layer.duration = slot.duration
      }
      // edges: mirrored tiles past the clip's border when the template has them (AE Motion
      // Tile + Mirror Edges: the framing stays the editor's, no extra crop)
      const tiled = slot.effects.some(e => e.type === 'motion_tile')
      layer.effects = [...(layer.effects ?? []), ...slot.effects.map(e => ({ ...e, id: uid('fx') }))]
      for (const e of slot.effects.slice(0, 2)) aiStep('fx', `${e.type.replace(/^(sx_|pro_)/, '').replace(/_/g, ' ')} en ${tcS(slot.start)}`, slot.start, a.duration)
      // everything else the slot carries: motion blur switch, blend mode, opacity & effect keys
      if (slot.motionBlur) layer.motionBlur = true
      if (slot.blendMode && slot.blendMode !== 'normal') layer.blendMode = slot.blendMode
      const rest = slot.keyframes.filter(k => !['x', 'y', 'scale', 'rotation', 'remap'].includes(k.property) && k.keyframes.length)
      if (rest.length) layer.keyframes = [...(layer.keyframes ?? []).filter(k => !rest.some(r => r.property === k.property)), ...rest]
      const cam = slot.keyframes.filter(k => ['x', 'y', 'scale', 'rotation'].includes(k.property) && k.keyframes.length)
      if (cam.length) {
        // without tiles the clip must keep covering the frame through the move (no black
        // corners), and the extra zoom that takes stays small (cropping more of the clip than
        // the editor would is worse than a gentler move): past MAX_OVERSCAN the move is softened
        let keys = cam
        const half = contentHalf.get(layer.id)
        if (half && !tiled) {
          let amt = 1, k = coverScale(keys, layer, half, W, H)
          while (k > MAX_OVERSCAN && amt > 0.15) { amt = +(amt - 0.1).toFixed(2); keys = softenCamera(cam, amt); k = coverScale(keys, layer, half, W, H) }
          if (k > 1.002) layer.scale = +((layer.scale ?? 1) * Math.min(k, MAX_OVERSCAN) * 1.01).toFixed(4)
        }
        const nul = { ...makeClipBase(tCam.id, `Cámara ${slot.templateSlot!.index + 1}`, slot.start, slot.duration), kind: 'null', keyframes: keys, label: defaultLabel('null') } as unknown as Clip
        doc.clips.push(nul); layer.parentId = nul.id; camUsed = true
      }
    }
    if (camUsed) doc.tracks = [tCam, ...doc.tracks]
  } catch (e) { warnings.push('No se pudo copiar efectos/cámara del template: ' + (e as Error).message) }
  onProgress('Listo', 1)
  return { doc, warnings, scenes: nScenes }
}

/** Copy CC on its own: match the selected layers of a doc to a reference video's colour. */
export async function copyColorToLayers(doc: ProjectDoc, ref: AssetMeta, clipIds: string[], amount: number, onProgress: Progress): Promise<ProjectDoc> {
  return (await copyColorToLayersReport(doc, ref, clipIds, amount, onProgress)).doc
}

/** Same as copyColorToLayers, also says how many layers really got the grade (and which were skipped). */
export interface CopyCCReport { doc: ProjectDoc; applied: number; skipped: string[]; method: 'pairs' | 'stats'; pairs: PairSource[]; notes: string[] }
export async function copyColorToLayersReport(doc: ProjectDoc, ref: AssetMeta, clipIds: string[], amount: number, onProgress: Progress, opts: { useTrace?: boolean } = {}): Promise<CopyCCReport> {
  const d: ProjectDoc = JSON.parse(JSON.stringify(doc))
  // layers of the main comp AND of pre-comps (the timeline may be showing a pre-comp)
  const targets = [...d.clips, ...(d.precomps ?? []).flatMap(p => p.clips)].filter(c => clipIds.includes(c.id))
  // footage of a layer: its own asset, or the first footage inside a pre-comp (nested pre-comps too)
  const footageOf = (c: Clip, depth = 0): string | undefined => {
    if (c.kind === 'video' || c.kind === 'image') return (c as { assetId: string }).assetId
    if (c.kind !== 'precomp' || depth > 4) return undefined
    const pc = d.precomps?.find(p => p.id === (c as { precompId: string }).precompId)
    for (const x of pc?.clips ?? []) { const a = footageOf(x, depth + 1); if (a && a !== ref.id) return a }
    return undefined
  }
  let applied = 0
  const skipped: string[] = []
  // 1) exact: find the edit's scenes un-graded (the project's footage, else trace.moe) and measure
  //    the CC from the original/edited pairs → one grade for every layer
  let pairs: PairSource[] = [], notes: string[] = []
  try {
    const footage = d.assets.filter(a => a.id !== ref.id && (a.kind === 'video' || a.kind === 'image'))
    const r = await gradeFromPairs(ref, footage, (ph, p) => onProgress(ph, p * 0.9), { useTrace: opts.useTrace !== false })
    pairs = r.pairs; notes = r.notes
    // only trust it when it really explains the edit's colours
    if (r.effect && (r.error ?? 1) < (r.errorBefore ?? 0) * 0.85) {
      const fx = { ...r.effect, params: { ...r.effect.params, mix: Math.min(1, Math.max(0, amount)) } }
      for (const c of targets) {
        if (!footageOf(c)) { skipped.push(c.name); continue }
        c.effects = [...(c.effects ?? []).filter(e => !(e as Effect & { cc?: boolean }).cc), { ...fx, id: uid('fx'), cc: true } as Effect]
        applied++
      }
      return { doc: d, applied, skipped, method: 'pairs', pairs, notes }
    }
    if (r.effect) notes.push('Las escenas encontradas no explicaban bien el color, usé el método aproximado.')
  } catch (e) { notes.push(`Búsqueda de escenas falló: ${e instanceof Error ? e.message : String(e)}`) }
  // 2) approximate: match the colour statistics of the edit (different scenes)
  onProgress('Midiendo el color del template…', 0.9)
  const refHist = await referenceHist(ref)
  for (let i = 0; i < targets.length; i++) {
    const c = targets[i]
    const asset = d.assets.find(x => x.id === footageOf(c))
    if (!asset) { skipped.push(c.name); continue }
    onProgress(`Igualando ${c.name}…`, 0.9 + 0.09 * (i / targets.length))
    let fx: Effect
    // the layer's own source range; a pre-comp shows its footage from the start
    try { fx = colorMatchEffect(c.kind === 'precomp' ? await sampleHist(asset, 0, 0, 12) : await layerHist(c, asset), refHist, amount) } catch { skipped.push(c.name); continue }
    // re-running Copy CC replaces the previous one (old versions added exposure/contrast/… marked cc)
    c.effects = [...(c.effects ?? []).filter(e => !(e as Effect & { cc?: boolean }).cc), { ...fx, cc: true } as Effect]
    applied++
  }
  return { doc: d, applied, skipped, method: 'stats', pairs, notes }
}
