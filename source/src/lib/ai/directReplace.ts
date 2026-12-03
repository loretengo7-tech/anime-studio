/**
 * ANIME STUDIO — "Reemplazo directo"
 *
 * From an analysed template (reference edit) + the user's clips, builds the edit
 * straight in the timeline, the way editors do it by hand:
 *   - shots of the template that show the SAME scene reuse the same clip (repeat detection)
 *   - for every shot the best moment of the clip is picked from its measured motion
 *     (action shots → the most active window, calm shots → the calmest)
 *   - clips at 120 fps or more become "Precomp N" (comp at the clip's fps) with
 *     Twixtor inside at its best settings (no Velocity), and the pre-comp layer gets
 *     Time Remap keyframes that copy the template's speed in that shot
 *   - lower-fps clips go in as plain layers with the same Time Remap keys
 * Copy CC (owner/admin): measures the template's colour and matches every clip to it.
 */
import type { AssetMeta, Clip, ProjectDoc, Track, EffectInstance as Effect } from '@/lib/engine/types'
import { createDefaultProject, makeClipBase, uid, defaultLabel } from '@/lib/engine/types'
import { defaultParams } from '@/lib/engine/effects'
import { generateVelocityPreset, sampleRemap } from '@/lib/engine/speed'
import type { EditAnalysis, TemplateSpec } from './editTemplate'
import { buildTemplateProject, shotVelocity } from './editTemplate'
import { askClaude } from './aiClient'
import { executeOperations } from '@/lib/engine/aiTools'
import type { AIOperation } from '@/lib/engine/types'

const SLOW_SRC = 0.5 // seconds of real footage per shot before the slow-mo stretch
const CAMERA_MOVES = false // copying the template camera is off: the clips move through the slow-mo remap instead
export const HIGH_FPS = 119.5

export interface DirectReplaceOptions { copyCC?: boolean; ccAmount?: number; reframe?: boolean }
export interface DirectReplaceResult { doc: ProjectDoc; warnings: string[]; precomps: number; scenes: number; interp: { clipId: string; from: number; to: number; fps: number }[] }
type Progress = (phase: string, p: number) => void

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

/** colour of the reference edit (whole edit, sampled) */
async function referenceColor(ref: AssetMeta): Promise<ColorStats> {
  const v = await openVideo(ref)
  const dur = ref.duration || v.duration || 1
  const ctx = smallCtx(), acc = newAcc()
  const n = Math.max(6, Math.min(40, Math.round(dur * 2)))
  for (let i = 0; i < n; i++) { await seekTo(v, (i + 0.5) * dur / n); accumulate(grab(v, ctx), acc) }
  v.removeAttribute('src'); v.load()
  return finish(acc)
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

// ------------------------------------------------------------------ speed
/** source seconds a shot needs, from the template's speed in that shot */
function speedFactor(preset: string, highFps: boolean): number {
  switch (preset) {
    case 'twixtor_slow': return highFps ? 0.2 : 0.5
    case 'smooth_slow': return highFps ? 0.35 : 0.6
    case 'decelerate': return 0.75 // 100% → 50% ramp: three quarters of the footage
    case 'velocity_hit': case 'crash_zoom': return 1.2
    case 'smooth_ramp': case 'slow_build': case 'pulse': return 1.1
    default: return 1
  }
}
function remapKeys(preset: string, intensity: number, len: number, src0: number, srcLen: number, compFps: number) {
  const tr = generateVelocityPreset(preset === 'none' ? 'linear' : preset, srcLen, intensity)
  // like the editors do it by hand: 2 Time Remap keys (start / end dragged out) = an even, smooth slow-mo;
  // only real speed-ramp presets get the curve
  const n = /ramp|velocity|hit|crash/.test(preset) ? 6 : 1
  const f = 1 / Math.max(1, compFps)
  const out: { id: string; time: number; value: number; easing: 'linear' | 'easeInOut' }[] = []
  for (let i = 0; i <= n; i++) {
    const u = i / n
    out.push({ id: uid('kf'), time: +(Math.min(len - f, u * len)).toFixed(4), value: +(src0 + sampleRemap(tr, u) * srcLen).toFixed(4), easing: n > 1 ? 'easeInOut' : 'linear' })
  }
  return out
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

// ------------------------------------------------------------------ main
export async function directReplace(
  spec: TemplateSpec, a: EditAnalysis, ref: AssetMeta, clips: AssetMeta[], opts: DirectReplaceOptions, onProgress: Progress,
): Promise<DirectReplaceResult> {
  const warnings: string[] = []
  if (!clips.length) throw new Error('Importá tus clips primero.')
  onProgress('Buscando escenas repetidas en el template…', 0.02)
  const groups = await sceneGroups(a)
  const nScenes = Math.max(0, ...groups) + 1
  if (clips.length > nScenes) warnings.push(`Subiste ${clips.length} clips y el template usa ${nScenes} escenas: ${clips.length - nScenes} clip(s) no se usaron (${clips.slice(nScenes).map(c => c.name).join(', ')}).`)
  if (clips.length < nScenes) warnings.push(`El template usa ${nScenes} escenas y subiste ${clips.length} clips: algunos clips se repiten.`)

  // profile the clips that will be used
  const used = clips.slice(0, Math.min(clips.length, nScenes))
  const prof: ClipProfile[] = []
  for (let i = 0; i < used.length; i++) {
    onProgress(`Analizando ${used[i].name} (${i + 1}/${used.length})…`, 0.08 + 0.7 * (i / used.length))
    prof.push(await profileClip(used[i], p => onProgress(`Analizando ${used[i].name} (${i + 1}/${used.length})…`, 0.08 + 0.7 * ((i + p) / used.length))))
  }
  const refColor = opts.copyCC ? (onProgress('Midiendo el color del template…', 0.8), await referenceColor(ref)) : null

  // ---- doc
  onProgress('Armando el timeline…', 0.9)
  let doc = createDefaultProject(`${spec.name} · Reemplazo directo`)
  const W = Math.max(16, Math.round(a.width / 2) * 2), H = Math.max(16, Math.round(a.height / 2) * 2)
  // 60 fps comp: the slow-mo is interpolated, so the edit can be as fluid as the screen
  // (a 30 fps template made the viewer show only 30 distinct frames per second)
  const fps = Math.max(60, Math.round(a.fps) || 30)
  doc.composition = { width: W, height: H, fps, duration: a.duration, background: '#000000' }
  const tr = (kind: Track['kind'], name: string, height = 56): Track => ({ id: uid('track'), kind, name, locked: false, visible: true, muted: false, height })
  const tClips = tr('video', 'Clips', 64), tMusic = tr('audio', 'Music', 56)
  doc.tracks = [tClips, tMusic]
  doc.assets = [ref, ...clips.filter(c => c.id !== ref.id)]
  doc.bpm = a.bpm; doc.beats = a.beats
  doc.markers = a.cuts.map(c => ({ id: uid('mk'), time: c, label: 'cut', color: '#8b5cf6' }))
  doc.clips.push({ ...makeClipBase(tMusic.id, `${ref.name} (music)`, 0, a.duration), kind: 'audio', assetId: ref.id, inPoint: 0, fadeIn: 0, fadeOut: 0, volume: 1, label: defaultLabel('audio') } as Clip)
  const pcs: NonNullable<ProjectDoc['precomps']> = []
  doc.precomps = pcs

  // template energy: which shots are "action"
  const segMotion = a.segments.map(s => s.motion)
  const med = [...segMotion].sort((x, y) => x - y)[Math.floor(segMotion.length / 2)] ?? 0
  const precompOf = new Map<string, string>() // asset → precomp id
  const windowOf = new Map<number, number>()    // scene group → chosen in-point
  const usedWin = new Map<string, [number, number][]>()
  let pcCount = 0
  const slowOf = new Map<string, number>()
  const reframeJobs: { layer: Clip; asset: AssetMeta; g: number; src0: number; srcLen: number; len: number }[] = []
  const camOps: AIOperation[] = []
  const layerOf = new Map<number, Clip>() // template shot → our layer
  const interp: { clipId: string; from: number; to: number; fps: number }[] = []

  a.segments.forEach((seg, k) => {
    const s = spec.segments[k]
    const g = groups[k]
    const p = prof[g % prof.length]
    const asset = p.asset
    const len = Math.max(1 / fps, seg.end - seg.start)
    // every video clip gets the slow-motion routine: a short real moment (~0.5 s) stretched over the
    // whole shot by Twixtor (interpolated frames = smooth) + Time Remap on the outer pre-comp
    const high = asset.kind === 'video' && len > 0.3
    const vel = shotVelocity(s, a, k)
    const preset = vel.preset
    // 120 fps+: Twixtor slows the clip ×k inside its pre-comp (a 0.5 s clip becomes k×0.5 s), so the
    // outer pre-comp can be Time-Remapped to last seconds — the editors' "precomp → twixtor → precomp" routine
    const kSlow = high ? (Math.min(10, Math.max(2, Math.ceil(len / Math.min(SLOW_SRC, Math.max(0.05, asset.duration || len)))))) : 1
    const srcLen = Math.min(Math.max(0.05, (asset.duration || len) - 0.02), (len * speedFactor(preset, false)) / kSlow)

    // ---- best moment (once per scene: repeated shots reuse it, like the template)
    let src0 = windowOf.get(g)
    if (src0 === undefined) {
      const action = seg.motion >= med || s?.role === 'drop' || s?.role === 'impact'
      const wN = Math.max(1, Math.round(srcLen / p.step))
      const taken = usedWin.get(asset.id) ?? []
      let best = 0, bestScore = -Infinity
      for (let i = 0; i + wN <= Math.max(wN, p.energy.length); i++) {
        const t0 = i * p.step
        if (t0 + srcLen > (asset.duration || srcLen) + 1e-3) break
        let e = 0
        for (let j = i; j < Math.min(p.energy.length, i + wN); j++) e += p.energy[j]
        e /= wN
        let score = action ? e : -e
        if (taken.some(([x0, x1]) => t0 < x1 && t0 + srcLen > x0)) score -= 1e6 // another scene already uses it
        if (score > bestScore) { bestScore = score; best = t0 }
      }
      src0 = asset.kind === 'video' ? +best.toFixed(3) : 0
      windowOf.set(g, src0)
      usedWin.set(asset.id, [...taken, [src0, src0 + srcLen]])
    }

    const base = makeClipBase(tClips.id, asset.name, seg.start, len)
    let layer: Clip
    if (asset.kind === 'image') {
      layer = { ...base, kind: 'image', assetId: asset.id, label: defaultLabel('image') } as Clip
    } else if (high) {
      // ---- Precomp N (Twixtor) at the clip's fps: the clip slowed ×k with Twixtor (best settings, no Velocity)
      // ---- Precomp N: that pre-comp again (what the editor Time-Remaps), placed in the main timeline
      let pcId: string | undefined // every use gets its OWN pre-comps: shared ones fought over one decoder (repeats froze)
      const D = Math.max(0.05, (asset.duration || len) * kSlow)
      if (!pcId) {
        pcCount++
        const twId = uid('comp'), outerId = uid('comp')
        const inner = tr('video', asset.name, 64), mid = tr('video', `Precomp ${pcCount} (Twixtor)`, 64)
        const tw: Effect = { id: uid('fx'), type: 'twixtor', enabled: true, params: { ...defaultParams('twixtor'), interp: 2, vectors: 3, smartBlend: 1, speed: +(100 / kSlow).toFixed(3), inputFps: 0 }, paramKeyframes: {} }
        // the window this shot really uses: every real frame of it is decoded once and the
        // in-betweens come from optical flow (saved with the project, rebuilt on open)
        const win = { from: +Math.max(0, src0 - 0.05).toFixed(4), to: +Math.min(asset.duration || 1e9, src0 + srcLen + 0.05).toFixed(4), fps: asset.fps || 60, quality: 'balanced' as const }
        pcs.push({
          id: twId, name: `Precomp ${pcCount} (Twixtor)`,
          composition: { width: W, height: H, fps: asset.fps, duration: D, background: '#000000' },
          tracks: [inner],
          clips: [{ ...makeClipBase(inner.id, asset.name, 0, D), kind: 'video', assetId: asset.id, inPoint: 0, tracking: null, trackingTarget: null, timeRemap: null, effects: [tw], label: defaultLabel('video'), smoothInterp: win } as unknown as Clip],
        })
        pcs.push({
          id: outerId, name: `Precomp ${pcCount}`,
          composition: { width: W, height: H, fps: asset.fps, duration: D, background: '#000000' },
          tracks: [mid],
          clips: [{ ...makeClipBase(mid.id, `Precomp ${pcCount} (Twixtor)`, 0, D), kind: 'precomp', precompId: twId, label: 15 } as Clip],
        })
        pcId = outerId
        interp.push({ clipId: (pcs.find(x => x.id === twId)!.clips[0]).id, from: win.from, to: win.to, fps: win.fps })
      }
      layer = { ...base, name: pcs.find(x => x.id === pcId)!.name, kind: 'precomp', precompId: pcId, label: 15 } as Clip
      // Time Remap in the slowed time: the editor stretches / squeezes these keys to choose how long it lasts
      const a0 = Math.min(D - 0.05, src0 * kSlow), aLen = Math.max(0.05, Math.min(D - a0, srcLen * kSlow))
      layer.keyframes = [{ property: 'remap', keyframes: remapKeys(preset, vel.intensity, len, a0, aLen, fps) }]
    } else {
      layer = { ...base, kind: 'video', assetId: asset.id, inPoint: src0, tracking: null, trackingTarget: null, timeRemap: null, label: defaultLabel('video') } as unknown as Clip
      layer.keyframes = [{ property: 'remap', keyframes: remapKeys(preset, vel.intensity, len, src0, srcLen, fps) }]
    }
    reframeJobs.push({ layer, asset, g, src0, srcLen, len }) // any resolution: decided below from the REAL frame size
    if (refColor) layer.effects = [...(layer.effects ?? []), ...matchColorEffects(p.colorAt(src0, src0 + srcLen), refColor, opts.ccAmount ?? 1)]
    // the template's music is the only audio: clip sound (stretched by the remap) muddies it
    layer.muted = true
    doc.clips.push(layer)
    layerOf.set(k, layer)
    // the template's camera moves / shakes / zooms on this shot
    const mm = (a as { motion?: ({ shake: number; zoom: number } | null)[] }).motion?.[k]
    const cam = s?.camera?.type && s.camera.type !== 'none' ? s.camera.type : mm && Math.abs(mm.zoom) > 0.02 ? (mm.zoom > 0 ? 'zoom_in' : 'zoom_out') : null
    if (cam) camOps.push({ op: 'camera_move', clipId: layer.id, type: cam, intensity: s?.camera?.intensity ?? Math.min(2, 0.5 + Math.abs(mm?.zoom ?? 0) * 5) } as AIOperation)
    const shake = Math.max(s?.shake ?? 0, mm && mm.shake > 1.5 ? Math.min(1.5, mm.shake / 6) : 0)
    if (shake > 0.05) camOps.push({ op: 'impact_shake', clipId: layer.id, atTime: seg.start, intensity: shake, duration: Math.min(len, 0.25 + 0.2 * shake) } as AIOperation)
  })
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
      if (!sw || !sh || Math.abs(sw / sh - W / H) / (W / H) < 0.03) continue // same shape: it already fills the frame
      onProgress(`Detectando personajes (${i + 1}/${reframeJobs.length})…`, 0.9 + 0.09 * (i / reframeJobs.length))
      const key = `${j.asset.id}:${j.src0}:${j.srcLen.toFixed(2)}`
      let pts = found.get(key)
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
      // edges: the layer is scaled to keep covering the frame (below), no mirrored tiles
      layer.effects = [...(layer.effects ?? []), ...slot.effects.filter(e => e.type !== 'motion_tile').map(e => ({ ...e, id: uid('fx') }))]
      // everything else the slot carries: motion blur switch, blend mode, opacity & effect keys
      if (slot.motionBlur) layer.motionBlur = true
      if (slot.blendMode && slot.blendMode !== 'normal') layer.blendMode = slot.blendMode
      const rest = slot.keyframes.filter(k => !['x', 'y', 'scale', 'rotation', 'remap'].includes(k.property) && k.keyframes.length)
      if (rest.length) layer.keyframes = [...(layer.keyframes ?? []).filter(k => !rest.some(r => r.property === k.property)), ...rest]
      const cam = slot.keyframes.filter(k => ['x', 'y', 'scale', 'rotation'].includes(k.property) && k.keyframes.length)
      if (cam.length) {
        // the clip must keep covering the frame through the move (no black corners), and the
        // extra zoom that takes stays small (cropping more of the clip than the editor would is
        // worse than a gentler move): past MAX_OVERSCAN the move itself is softened
        let keys = cam
        const half = contentHalf.get(layer.id)
        if (half) {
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
  if (CAMERA_MOVES && camOps.length) { try { const r = executeOperations(doc, camOps); doc = r.doc; if (r.errors.length) warnings.push(...r.errors.slice(0, 3)) } catch (e) { warnings.push('Movimientos de cámara: ' + (e as Error).message) } }
  onProgress('Listo', 1)
  return { doc, warnings, precomps: pcCount, scenes: nScenes, interp }
}

/** Copy CC on its own: match the selected layers of a doc to a reference video's colour. */
export async function copyColorToLayers(doc: ProjectDoc, ref: AssetMeta, clipIds: string[], amount: number, onProgress: Progress): Promise<ProjectDoc> {
  onProgress('Midiendo el color del template…', 0.05)
  const refColor = await referenceColor(ref)
  const d: ProjectDoc = JSON.parse(JSON.stringify(doc))
  const targets = d.clips.filter(c => clipIds.includes(c.id))
  for (let i = 0; i < targets.length; i++) {
    const c = targets[i]
    const assetId = c.kind === 'video' || c.kind === 'image' ? (c as { assetId: string }).assetId
      : c.kind === 'precomp' ? (d.precomps?.find(p => p.id === (c as { precompId: string }).precompId)?.clips.find(x => x.kind === 'video') as { assetId?: string } | undefined)?.assetId : undefined
    const asset = d.assets.find(x => x.id === assetId)
    if (!asset) continue
    onProgress(`Igualando ${c.name}…`, 0.1 + 0.85 * (i / targets.length))
    const p = await profileClip(asset, () => {})
    c.effects = [...c.effects.filter(e => !(e as Effect & { cc?: boolean }).cc), ...matchColorEffects(p.color, refColor, amount).map(e => ({ ...e, cc: true }))]
  }
  return d
}
