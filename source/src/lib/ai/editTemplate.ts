/**
 * ANIME STUDIO — "Template from an edit"
 *
 *  1. analyzeReference(): measures the reference edit ON THE DEVICE — cuts (frame
 *     difference), white flashes (brightness spikes), motion per shot, beats + BPM of
 *     its music, and grabs small frames at the start/middle/end of each shot.
 *  2. requestTemplate(): sends those measurements + frames to Claude, which describes
 *     each shot (role, what kind of clip fits, zoom / pan / shake, speed ramp, effects,
 *     flash, text). Timings always come from the measurement, never from the model.
 *  3. buildTemplateProject(): a new project with the reference music, one placeholder
 *     layer per shot ("slot") carrying the moves and effects, flash layers, a global FX
 *     adjustment layer, cut markers and the beat grid.
 *  4. fillTemplate(): replaces every slot with the user's clips (keeping timing, moves,
 *     effects and the speed ramp). Run it again to shuffle.
 */
import { z } from 'zod'
import type Anthropic from '@anthropic-ai/sdk'
import type { AssetMeta, Clip, ProjectDoc, Track, AIOperation, TextClip } from '@/lib/engine/types'
import { createDefaultProject, makeClipBase, uid, defaultLabel } from '@/lib/engine/types'
import { EFFECT_MAP } from '@/lib/engine/effects'
import { VELOCITY_PRESETS } from '@/lib/engine/speed'
import { executeOperations } from '@/lib/engine/aiTools'
import { detectBeats } from '@/lib/engine/audio'
import { askClaude } from './aiClient'
import { estimateMotion, shotMotion, decimate, type MotionSample, type ShotMotion } from './motionMeasure'
import { decodeAllFrames } from '@/lib/media/mp4Frames'
import { analyzeFrames, frameFeatures, type FrameFeat, type FullMeasure, type MeasuredTransition, type TextOverlay, type SpeedRamp, type CurveKey } from './refAnalysis'

// ================================================================ 1. analysis

export interface Segment { i: number; start: number; end: number; motion: number; brightness: number }
export interface EditAnalysis {
  assetId: string
  name: string
  duration: number
  fps: number
  width: number
  height: number
  cuts: number[]
  flashes: number[]
  beats: number[]
  bpm: number
  segments: Segment[]
  frames: { seg: number; at: number; pos: 'start' | 'mid' | 'end'; jpeg: string }[] // base64 (no data: prefix)
  /** Measured camera motion per shot (same order as segments); null when too short. */
  motion?: (ShotMotion | null)[]
  /** True when every frame was decoded (cuts on the exact frame, transitions measured). */
  exact?: boolean
  /** Frame-exact only: transitions as curves (slide + bounce, flash, blur, lens-blur pulse). */
  transitions?: MeasuredTransition[]
  /** Frame-exact only: text / graphic overlays that stay across cuts. */
  texts?: TextOverlay[]
  /** Frame-exact only: content speed per shot (same order as segments). */
  speed?: (SpeedRamp | null)[]
}
export interface AnalysisProgress { phase: string; progress: number }

function seek(el: HTMLVideoElement, t: number): Promise<void> {
  return new Promise(resolve => {
    let done = false
    const fin = () => { if (done) return; done = true; clearTimeout(cap); el.removeEventListener('seeked', fin); resolve() }
    el.addEventListener('seeked', fin)
    const cap = setTimeout(fin, 2500)
    try { el.currentTime = t } catch { fin() }
  })
}
const median = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }

/**
 * Decode EVERY frame (WebCodecs, no seeks) and measure the edit frame by frame: exact cuts,
 * camera (pan / zoom / rotation), transitions as curves, overlays and content speed.
 * Returns null when the file can't be decoded this way (the caller falls back to seeking).
 */
async function measureExact(asset: AssetMeta, vw: number, vh: number, onProgress: (p: AnalysisProgress) => void, isCancelled: () => boolean): Promise<(FullMeasure & { diff: number[] }) | null> {
  if (typeof VideoDecoder === 'undefined' || !asset.url) return null
  let blob: Blob
  try { blob = await (await fetch(asset.url)).blob() } catch { return null }
  const fw = 192, fh = Math.max(16, Math.round(192 * vh / Math.max(1, vw) / 2) * 2)
  const cv = document.createElement('canvas'); cv.width = fw; cv.height = fh
  const ctx = cv.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'
  const feats: FrameFeat[] = []
  const MAX = 9000 // ≈ 2.5 min at 60 fps; luma is ~16 KB per frame
  const r = await decodeAllFrames(blob, f => {
    if (feats.length >= MAX) return
    ctx.drawImage(f, 0, 0, fw, fh)
    feats.push(frameFeatures(ctx.getImageData(0, 0, fw, fh).data, fw, fh))
  }, { isCancelled, onProgress: p => onProgress({ phase: 'Reading every frame…', progress: 0.03 + 0.3 * p }) })
  if (!r.count || feats.length < 8 || !(r.fps > 0)) return null
  const m = await analyzeFrames(feats, r.fps, fw / 2, fh / 2, Math.round(vw / 2) * 2, Math.round(vh / 2) * 2,
    p => onProgress({ phase: 'Measuring cuts, camera, transitions and text…', progress: 0.33 + 0.27 * p }), isCancelled)
  const diff = [0]
  for (let k = 1; k < feats.length; k++) { const a = feats[k - 1].lum, b = feats[k].lum; let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); diff.push(s / a.length / 255) }
  return { ...m, diff }
}

export async function analyzeReference(asset: AssetMeta, onProgress: (p: AnalysisProgress) => void, isCancelled: () => boolean = () => false): Promise<EditAnalysis> {
  const el = document.createElement('video')
  el.muted = true; el.playsInline = true; el.preload = 'auto'; el.crossOrigin = 'anonymous'
  el.src = asset.url
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error('The video did not load')), 20000)
    el.onloadeddata = () => { clearTimeout(t); res() }
    el.onerror = () => { clearTimeout(t); rej(new Error('The video could not be decoded')) }
  })
  const duration = Math.max(0.2, el.duration || asset.duration)
  const vw = el.videoWidth || asset.width, vh = el.videoHeight || asset.height
  let cuts: number[], flashes: number[], segments: Segment[], motion: (ShotMotion | null)[]
  let exact: (FullMeasure & { diff: number[] }) | null = null
  try { exact = await measureExact(asset, vw, vh, onProgress, isCancelled) } catch (e) { if ((e as Error)?.message === 'Cancelled') throw e; exact = null }
  if (exact) {
    const ex = exact
    cuts = ex.cuts; flashes = ex.flashes
    const B = ex.bounds.length >= 2 ? ex.bounds : [0, ...ex.cuts, duration]
    segments = []
    for (let j = 0; j < B.length - 1; j++) {
      const k0 = Math.round(B[j] * ex.fps) + 1, k1 = Math.round(B[j + 1] * ex.fps)
      let dm = 0, br = 0, n = 0
      for (let k = k0; k < k1 && k < ex.diff.length; k++) { dm += ex.diff[k]; br += ex.luma[k] ?? 0; n++ }
      segments.push({ i: j, start: +B[j].toFixed(3), end: +B[j + 1].toFixed(3), motion: +(n ? dm / n * 100 : 0).toFixed(2), brightness: +(n ? br / n : ex.luma[Math.min(ex.luma.length - 1, k0)] ?? 0).toFixed(2) })
    }
    motion = segments.map((_, j) => ex.camera[j] ?? null)
  } else {
    const r = await measureBySeeking()
    cuts = r.cuts; flashes = r.flashes; segments = r.segments; motion = r.motion
  }
  async function measureBySeeking(): Promise<{ cuts: number[]; flashes: number[]; segments: Segment[]; motion: (ShotMotion | null)[] }> {
    // sampling: 12 samples/s up to ~900 samples
    // 24 samples/s catches shakes up to ~12 Hz; long references get fewer samples
    const rate = Math.max(3, Math.min(24, 900 / duration))
    const n = Math.max(2, Math.floor(duration * rate))
    const W = 64, H = Math.max(8, Math.round(64 * vh / Math.max(1, vw)))
    const small = document.createElement('canvas'); small.width = W; small.height = H
    const sctx = small.getContext('2d', { willReadFrequently: true })!
    const lum: Float32Array[] = []
    const bright: number[] = [], diff: number[] = [0]
    for (let k = 0; k < n; k++) {
      if (isCancelled()) throw new Error('Cancelled')
      await seek(el, Math.min(duration - 0.01, (k + 0.5) / rate))
      sctx.drawImage(el, 0, 0, W, H)
      const d = sctx.getImageData(0, 0, W, H).data
      const l = new Float32Array(W * H)
      let sum = 0
      for (let i = 0; i < l.length; i++) { l[i] = (d[i * 4] * 0.2126 + d[i * 4 + 1] * 0.7152 + d[i * 4 + 2] * 0.0722) / 255; sum += l[i] }
      bright.push(sum / l.length)
      if (k > 0) { const p = lum[k - 1]; let s = 0; for (let i = 0; i < l.length; i++) s += Math.abs(l[i] - p[i]); diff.push(s / l.length) }
      lum.push(l)
      if (k % 6 === 0) onProgress({ phase: 'Reading the edit frame by frame…', progress: 0.05 + 0.55 * (k / n) })
    }
    // flashes: brightness spike above the local median that falls back quickly
    const flashes: number[] = []
    for (let k = 1; k < n - 1; k++) {
      const win = bright.slice(Math.max(0, k - 6), Math.min(n, k + 7))
      if (bright[k] - median(win) > 0.22 && bright[k] > 0.6 && bright[k] >= bright[k - 1] && bright[k] >= bright[k + 1]) {
        const t = (k + 0.5) / rate
        if (!flashes.length || t - flashes[flashes.length - 1] > 0.2) flashes.push(+t.toFixed(3))
      }
    }
    // cuts: big frame difference vs the clip's typical motion (flash frames excluded)
    const md = median(diff.slice(1))
    const thr = Math.max(0.09, md * 3.5)
    const cuts: number[] = []
    const frameDiff = (x: number, y: number) => { const p = lum[x], q = lum[y]; let s = 0; for (let i = 0; i < p.length; i++) s += Math.abs(p[i] - q[i]); return s / p.length }
    for (let k = 1; k < n; k++) {
      const t = k / rate
      if (diff[k] < thr) continue
      if (flashes.some(f => Math.abs(f - t) < 0.12)) continue
      if (!cuts.length || t - cuts[cuts.length - 1] > 0.15) cuts.push(+t.toFixed(3))
    }
    // AMV classic: a white flash hides the cut — compare the picture before and after the flash
    for (const f of flashes) {
      const k = Math.round(f * rate - 0.5)
      let a = k - 1, b = k + 1
      while (b < n - 1 && bright[b] - median(bright.slice(Math.max(0, k - 6), Math.min(n, k + 7))) > 0.15) b++
      if (a < 0 || b >= n) continue
      if (frameDiff(a, b) > thr) {
        const t = +(b / rate).toFixed(3)
        if (!cuts.some(c => Math.abs(c - t) < 0.15)) cuts.push(t)
      }
    }
    cuts.sort((x, y) => x - y)
    // segments between cuts (merge the shortest when there are too many for one request)
    let bounds = [0, ...cuts, duration]
    while (bounds.length - 1 > 48) {
      let mi = 1, ml = Infinity
      for (let j = 1; j < bounds.length - 1; j++) { const l = bounds[j + 1] - bounds[j - 1]; if (l < ml) { ml = l; mi = j } }
      bounds.splice(mi, 1)
    }
    const segments: Segment[] = []
    for (let j = 0; j < bounds.length - 1; j++) {
      const a = bounds[j], b = bounds[j + 1]
      const ks: number[] = []; for (let k = Math.ceil(a * rate) + 1; k < Math.floor(b * rate); k++) ks.push(k)
      const motion = ks.length ? ks.reduce((s, k) => s + diff[k], 0) / ks.length : 0
      const br = ks.length ? ks.reduce((s, k) => s + bright[k], 0) / ks.length : bright[Math.min(n - 1, Math.floor(a * rate))]
      segments.push({ i: j, start: +a.toFixed(3), end: +b.toFixed(3), motion: +(motion * 100).toFixed(2), brightness: +br.toFixed(2) })
    }
    // measured camera motion (global pan / zoom between consecutive samples)
    onProgress({ phase: 'Measuring camera moves and shakes…', progress: 0.6 })
    const samples: MotionSample[] = new Array(n)
    for (let k = 1; k < n; k++) {
      if (diff[k] >= thr) continue // a cut, not a camera move
      samples[k] = estimateMotion(lum[k - 1], lum[k], W, H)
      if (k % 40 === 0) { if (isCancelled()) throw new Error('Cancelled'); await new Promise(r => setTimeout(r, 0)) }
    }
    const pxScale = (Math.round(vw / 2) * 2) / W // analysis px → template comp px (comp = reference size)
    const motion = segments.map(s => {
      const k0 = Math.ceil(s.start * rate), k1 = Math.floor(s.end * rate) - 1
      return k1 - k0 >= 3 ? shotMotion(samples, k0, k1, rate, pxScale) : null
    })
    return { cuts, flashes, segments, motion }
  }
  // frames for Claude: start/mid/end of each shot (≤ 40 images, 256 px wide JPEG)
  onProgress({ phase: 'Picking key frames…', progress: 0.62 })
  const fw = 256, fh = Math.max(16, Math.round(256 * vh / Math.max(1, vw)))
  const fc = document.createElement('canvas'); fc.width = fw; fc.height = fh
  const fctx = fc.getContext('2d')!
  const picks: { seg: number; at: number; pos: 'start' | 'mid' | 'end' }[] = []
  const triple = segments.length <= 13
  for (const s of segments) {
    const len = s.end - s.start
    if (triple && len > 0.5) picks.push({ seg: s.i, at: s.start + Math.min(0.08, len * 0.1), pos: 'start' })
    picks.push({ seg: s.i, at: s.start + len / 2, pos: 'mid' })
    if (triple && len > 0.5) picks.push({ seg: s.i, at: s.end - Math.min(0.08, len * 0.1), pos: 'end' })
  }
  const step = Math.max(1, Math.ceil(picks.length / 40))
  const frames: EditAnalysis['frames'] = []
  for (let k = 0; k < picks.length; k += step) {
    if (isCancelled()) throw new Error('Cancelled')
    const p = picks[k]
    await seek(el, Math.min(duration - 0.01, p.at))
    fctx.drawImage(el, 0, 0, fw, fh)
    frames.push({ ...p, at: +p.at.toFixed(3), jpeg: fc.toDataURL('image/jpeg', 0.72).split(',')[1] })
    onProgress({ phase: 'Picking key frames…', progress: 0.62 + 0.18 * (k / picks.length) })
  }
  el.removeAttribute('src'); el.load()
  // music: beats + BPM
  onProgress({ phase: 'Listening to the music (beats)…', progress: 0.82 })
  let beats: number[] = [], bpm = 0
  try { const r = await detectBeats(asset.url); beats = r.beats.map(b => +b.toFixed(3)); bpm = Math.round(r.bpm) } catch { /* no audio track */ }
  onProgress({ phase: 'Analysis done', progress: 1 })
  return {
    assetId: asset.id, name: asset.name, duration: +duration.toFixed(3), fps: exact ? +exact.fps.toFixed(3) : asset.fps || 30, width: vw, height: vh, cuts, flashes, beats, bpm, segments, frames, motion,
    ...(exact ? { exact: true, transitions: exact.transitions, texts: exact.texts, speed: exact.speed } : {}),
  }
}

// ================================================================ 2. Claude

const TEMPLATE_EFFECTS = ['glow', 'sx_deep_glow', 'rgb_split', 'chromatic_aberration', 'sx_chroma', 'zoom_blur', 'directional_blur', 'radial_blur', 'speed_lines', 'sx_speed_burst',
  'glitch', 'sx_glitch', 'sx_vhs', 'exposure', 'contrast', 'saturation', 'vignette', 'film_grain', 'sx_film', 'motion_echo', 'camera_shake', 'impact_flash', 'sx_light_leak',
  'sx_light_rays', 'sx_shockwave', 'sx_duotone', 'posterize_time', 'hue_shift', 'tint', 'gaussian_blur', 'sx_ink', 'sx_posterize', 'sharpen'].filter(t => EFFECT_MAP[t])
const CAMERA = ['none', 'zoom_in', 'zoom_out', 'pan_left_right', 'pan_right_left', 'rotate', 'ken_burns', 'push_in_shake'] as const
const VELOCITY = ['none', ...Object.keys(VELOCITY_PRESETS)]

const EffectZ = z.object({ type: z.string(), params: z.record(z.string(), z.coerce.number()).optional() })
const SegZ = z.object({
  i: z.coerce.number().int(),
  role: z.string().default('shot'),
  slotHint: z.string().default('any clip'),
  camera: z.object({ type: z.string().default('none'), intensity: z.coerce.number().default(1) }).default({ type: 'none', intensity: 1 }),
  shake: z.coerce.number().default(0),
  velocity: z.object({ preset: z.string().default('none'), intensity: z.coerce.number().default(1) }).default({ preset: 'none', intensity: 1 }),
  flashIn: z.boolean().default(false),
  effects: z.array(EffectZ).default([]),
  text: z.object({ content: z.string(), animation: z.string().optional(), position: z.string().optional(), size: z.string().optional(), glow: z.boolean().optional() }).nullable().optional(),
})
export const TemplateZ = z.object({
  name: z.string().default('AI Template'),
  summary: z.string().default(''),
  style: z.array(z.string()).default([]),
  instructions: z.array(z.string()).default([]),
  segments: z.array(SegZ),
  global: z.object({ effects: z.array(EffectZ).default([]) }).default({ effects: [] }),
})
export type TemplateSpec = z.infer<typeof TemplateZ>

function catalog(): string {
  return TEMPLATE_EFFECTS.map(t => {
    const d = EFFECT_MAP[t]
    return `- ${t} (${d.name}): ${d.params.map(p => `${p.key} ${p.min}..${p.max} (default ${p.default})`).join(', ')}`
  }).join('\n')
}

const SYSTEM = `You are the template designer of ANIME STUDIO, an anime / AMV video editor.
You receive the MEASURED structure of a reference edit (shots with exact start/end, cut times, white-flash times, motion energy per shot, beats and BPM of its music) and frames from each shot (labelled shot index + start/mid/end).
Your job: describe each shot so the editor can rebuild the same edit as a reusable template the user fills with their own clips.

Rules:
- Timings are measured: never invent or change times. Return exactly one entry per measured shot, same "i".
- Compare the start/mid/end frames of a shot to tell zoom in/out, pans, rotation and shake. High motion with similar framing usually means shake or fast action; a big scale change means a zoom.
- "velocity" = speed ramp of the clip inside the shot. Use a preset only when the shot clearly speeds up/slows down (motion bursts on the beat, slow-motion feel).
- "flashIn": true when the shot starts with a white flash (a flash time falls on its start).
- Effects: only from the catalog below, only the ones you can actually see (glow on bright highlights, RGB split / chromatic on impacts, zoom blur on fast zooms, film grain/VHS look, color grade via saturation/contrast/tint...). Keep params inside the ranges. 0-3 effects per shot. When unsure, add NO effect: a wrong effect (black & white, heavy color, distortion the reference does not show) looks far worse than a missing one. Never black & white / desaturate unless the reference frames are clearly grey.
- "global.effects": looks applied to the WHOLE edit (overall color grade, grain, vignette).
- "slotHint": the kind of clip that fits that shot, short (e.g. "close-up face, calm", "fast action / attack", "wide scenery", "character turning").
- "role": one of intro, build, drop, impact, calm, outro, endcard. "endcard" = a platform end screen (TikTok / Instagram / CapCut logo, username search bar) that is NOT part of the edit.
- "text": only if the frames show on-screen text (copy it); otherwise null. Say where it sits ("position": top / center / bottom) and how big it is ("size": small = a signature, watermark or logo; medium = a caption; large = a title filling the width), and "glow": true when the letters have a soft halo. An editor's name or logo is usually small and centred.
- "name": a short catchy template name; "summary": one sentence about the style; "style": 2-5 tags.
- "measuredCamera" per shot is the REAL measured pan (travelPx), zoom (zoomChange, 0.1 = +10%) and shake (shakePx). The app rebuilds those moves exactly from the measurement; use them to understand the shot, and only set "camera"/"shake" for shots without a measurement.
- "instructions": 3-8 short, practical steps (in the language of USER NOTES, Spanish if none) telling the user how to recreate this edit with the template: which kind of scenes to pick for which part, where the drop is, what to keep in sync with the beat.

Camera types: ${CAMERA.join(', ')} (intensity 0.3-2).
Shake: 0 (none) to 2 (violent).
Velocity presets: ${VELOCITY.join(', ')} (intensity 0.3-2).
Effect catalog:
${''}`

export async function requestTemplate(a: EditAnalysis, userNotes: string, signal?: AbortSignal): Promise<TemplateSpec> {
  const measured = {
    duration: a.duration, fps: a.fps, size: `${a.width}x${a.height}`, bpm: a.bpm,
    beats: a.beats.slice(0, 400), cuts: a.cuts, flashes: a.flashes,
    shots: a.segments.map((s, k) => ({ i: s.i, start: s.start, end: s.end, length: +(s.end - s.start).toFixed(3), motion: s.motion, brightness: s.brightness, measuredCamera: a.motion?.[k] ? { travelPx: a.motion[k]!.travel, zoomChange: a.motion[k]!.zoom, shakePx: a.motion[k]!.shake } : null })),
    ...(a.transitions?.length ? { measuredTransitions: a.transitions.map(t => ({ type: t.type, start: t.start, end: t.end, cut: t.cut })) } : {}),
    ...(a.texts?.length ? { measuredTextOverlays: a.texts.map(t => ({ start: t.start, end: t.end, box: t.box, ...(t.glow > 0.05 ? { glow: true } : {}) })), textNote: 'These overlays are rebuilt automatically at the measured place and time: put their exact words in "text" of the shot where each overlay starts (same casing), and no other text.' } : {}),
  }
  const content: Anthropic.ContentBlockParam[] = [{ type: 'text', text: `MEASURED STRUCTURE:\n${JSON.stringify(measured)}` }]
  for (const f of a.frames) {
    content.push({ type: 'text', text: `shot ${f.seg} · ${f.pos} · t=${f.at}s` })
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpeg } })
  }
  content.push({ type: 'text', text: `${userNotes.trim() ? `USER NOTES: ${userNotes.trim()}\n` : ''}Answer ONLY with JSON (no markdown) of this shape:
{"name": string, "summary": string, "style": string[], "instructions": string[], "global": {"effects": [{"type": string, "params": {..}}]}, "segments": [{"i": number, "role": string, "slotHint": string, "camera": {"type": string, "intensity": number}, "shake": number, "velocity": {"preset": string, "intensity": number}, "flashIn": boolean, "effects": [{"type": string, "params": {..}}], "text": {"content": string, "animation": string, "position": "top"|"center"|"bottom", "size": "small"|"medium"|"large", "glow": boolean} | null}]}` })
  const raw = await askClaude({ kind: 'template', system: SYSTEM + catalog(), messages: [{ role: 'user', content }], maxTokens: 32000, signal })
  const i0 = raw.indexOf('{'), i1 = raw.lastIndexOf('}')
  if (i0 < 0 || i1 <= i0) throw new Error('Claude did not return a template (no JSON in the answer).')
  let json: unknown
  try { json = parseLooseJSON(raw.slice(i0, i1 + 1)) } catch { throw new Error('The template JSON from Claude was malformed — try again.') }
  const r = TemplateZ.safeParse(json)
  if (!r.success) throw new Error(`The template did not match the expected format: ${r.error.issues[0]?.message ?? 'invalid'}`)
  return sanitize(r.data, a)
}

/** Plain-language notes about what was measured (shakes, zooms, flashes, tempo). */
function measuredNotes(a: EditAnalysis): string[] {
  const out: string[] = []
  const sh = (a.motion ?? []).map((m, i) => (m && a.segments[i] && m.shake > 1.5 ? `${a.segments[i].start.toFixed(1)}s (${m.shake > 6 ? 'fuerte' : 'suave'})` : '')).filter(Boolean)
  if (sh.length) out.push(`Shakes medidos en: ${sh.slice(0, 10).join(', ')}${sh.length > 10 ? '…' : ''} — ya están como keyframes con motion blur.`)
  const zo = (a.motion ?? []).map((m, i) => (m && a.segments[i] && Math.abs(m.zoom) > 0.02 ? `${a.segments[i].start.toFixed(1)}s (${m.zoom > 0 ? '+' : ''}${Math.round(m.zoom * 100)}%)` : '')).filter(Boolean)
  if (zo.length) out.push(`Zooms en: ${zo.slice(0, 10).join(', ')}.`)
  if (a.flashes.length) out.push(`${a.flashes.length} flashes blancos (en la pista Flashes).`)
  if (a.transitions?.length) {
    const c: Record<string, number> = {}
    for (const t of a.transitions) c[t.type] = (c[t.type] || 0) + 1
    const name: Record<string, string> = { slide_bounce: 'deslizamiento con rebote', flash: 'flash de exposición', blur: 'blur direccional', lens_blur_pulse: 'pulso de lens blur', dissolve: 'disolvencia', invert: 'inversión', glitch: 'glitch' }
    out.push(`Transiciones medidas cuadro a cuadro (pista Transiciones): ${Object.entries(c).map(([k, n]) => `${n}× ${name[k] ?? k}`).join(', ')}.`)
  }
  if (a.texts?.length) out.push(`Texto medido: ${a.texts.map(t => `${t.start.toFixed(2)}–${t.end.toFixed(2)}s${t.glow > 0.05 ? ' con glow' : ''}`).join(', ')}.`)
  if (a.speed?.some(x => x?.frozen)) out.push('El contenido va en cámara súper lenta: los slots desaceleran (rampa 100% → 50%, receta Twixtor).')
  if (a.bpm) out.push(`Música a ${a.bpm} BPM, ${a.cuts.length} cortes: ${a.cuts.length && a.beats.length ? 'los cortes caen sobre el beat' : 'revisá que los cortes caigan en el beat'}.`)
  return out
}

/** Keep only valid shots / effects / presets and clamp every value. */
function sanitize(t: TemplateSpec, a: EditAnalysis): TemplateSpec {
  // watermarks / handles / end cards are not part of the edit
  t.segments = t.segments.filter(sg => Number.isInteger(sg.i) && sg.i >= 0 && sg.i < a.segments.length)
  for (const sg of t.segments) if (sg.text && (!sg.text.content?.trim() || /@|tiktok|instagram|capcut|\.com|_oficial|official/i.test(sg.text.content))) sg.text = null
  const fx = (list: { type: string; params?: Record<string, number> }[]) => list
    .filter(e => TEMPLATE_EFFECTS.includes(e.type) && EFFECT_MAP[e.type]?.category !== 'color') // colour = Copy CC
    .slice(0, 4)
    .map(e => {
      const def = EFFECT_MAP[e.type]
      const params: Record<string, number> = {}
      for (const p of def.params) { const v = e.params?.[p.key]; params[p.key] = typeof v === 'number' && Number.isFinite(v) ? Math.min(p.max, Math.max(p.min, v)) : p.default }
      return { type: e.type, params }
    })
  const byI = new Map(t.segments.map(s => [s.i, s]))
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo))
  return {
    ...t,
    name: t.name.slice(0, 60) || 'AI Template',
    instructions: [
      ...t.instructions.slice(0, 8).map(x => x.slice(0, 200)),
      ...measuredNotes(a),
    ],
    segments: a.segments.map(seg => {
      const s = byI.get(seg.i)
      return {
        i: seg.i,
        role: s?.role?.slice(0, 20) ?? 'shot',
        slotHint: s?.slotHint?.slice(0, 60) ?? 'any clip',
        camera: { type: s && (CAMERA as readonly string[]).includes(s.camera.type) ? s.camera.type : 'none', intensity: clamp(s?.camera.intensity ?? 1, 0.2, 2) },
        shake: clamp(s?.shake ?? 0, 0, 2),
        velocity: { preset: s && VELOCITY.includes(s.velocity.preset) ? s.velocity.preset : 'none', intensity: clamp(s?.velocity.intensity ?? 1, 0.2, 2) },
        flashIn: !!s?.flashIn || a.flashes.some(f => Math.abs(f - seg.start) < 0.12),
        effects: fx(s?.effects ?? []),
        text: s?.text ?? null,
      }
    }),
    global: { effects: fx(t.global.effects) },
  }
}

// ================================================================ 3. build

/**
 * Speed ramp of shot k: the measured ramp of the content when it can be seen; footage in
 * heavy slow motion (no ramp visible in the pixels) gets the editor's recipe — a slow clip
 * that decelerates 100% → 50% (Twixtor ramp). Otherwise the AI's choice.
 */
export function shotVelocity(s: { velocity?: { preset: string; intensity: number } } | undefined, a: EditAnalysis, k: number): { preset: string; intensity: number; baseSpeed?: number } {
  const ai = { preset: s?.velocity?.preset ?? 'none', intensity: s?.velocity?.intensity ?? 1 }
  if (!a.speed?.length) return ai
  let spd = a.speed[k]
  if (!spd) {
    // too short to measure: follow the rest of the edit (one editor, one routine)
    const m = a.speed.filter((x): x is SpeedRamp => !!x)
    if (m.length >= 3 && m.filter(x => x.frozen).length > m.length / 2) spd = { ratio: null, conf: 0, curve: [], level: 0, frozen: true }
    else return ai
  }
  if (spd.ratio !== null && spd.conf >= 0.3) {
    if (spd.ratio < 0.85) return { preset: 'decelerate', intensity: Math.min(1.7, Math.max(0.2, (1 - spd.ratio) / 0.5)) }
    if (spd.ratio > 1.2) return { preset: 'slow_build', intensity: 1 }
    return { preset: 'none', intensity: 1 }
  }
  if (spd.frozen) return { preset: 'decelerate', intensity: 1, baseSpeed: 0.35 }
  return ai
}

/** Measured rotation is clockwise +; the engine's rotation property is counter-clockwise + (y-up). */
const ROT_SIGN = -1
const SLOT_COLORS = ['#3a4a6b', '#4b3a6b', '#3a6b5a', '#6b4a3a', '#5a3a6b', '#3a5f6b', '#6b3a4f', '#4f6b3a']

const GAUSS_PER_SIGMA = 2, DIR_PER_SIGMA = 4.5, LIN_STOPS_PER_ENGINE_STOP = 2.2
export function buildTemplateProject(t: TemplateSpec, a: EditAnalysis, ref: AssetMeta): ProjectDoc {
  const doc = createDefaultProject(`Template · ${t.name}`)
  const W = Math.max(16, Math.round(a.width / 2) * 2), H = Math.max(16, Math.round(a.height / 2) * 2)
  doc.composition = { width: W, height: H, fps: Math.round(a.fps) || 30, duration: a.duration, background: '#000000' }
  const tr = (kind: Track['kind'], name: string, height = 56): Track => ({ id: uid('track'), kind, name, locked: false, visible: true, muted: false, height })
  const tText = tr('text', 'Text', 44), tFlash = tr('video', 'Flashes', 40), tFx = tr('adjustment', 'Global FX', 36), tSlots = tr('video', 'Slots (your clips)', 64), tMusic = tr('audio', 'Music', 56)
  doc.tracks = [tText, tFlash, tFx, tSlots, tMusic]
  doc.assets = [ref]
  doc.bpm = a.bpm
  doc.beats = a.beats
  doc.markers = a.cuts.map(c => ({ id: uid('mk'), time: c, label: 'cut', color: '#8b5cf6' }))
  // music of the reference (the edit's audio)
  doc.clips.push({ ...makeClipBase(tMusic.id, `${ref.name} (music)`, 0, a.duration), kind: 'audio', assetId: ref.id, inPoint: 0, fadeIn: 0, fadeOut: 0, volume: 1, label: defaultLabel('audio') } as Clip)
  // slots
  const ops: AIOperation[] = []
  const texts = a.texts ?? []
  const overlayOn = (t0: number, t1: number) => texts.some(o => o.start < t1 - 0.05 && o.end > t0 + 0.05)
  const range = (v: number[] | undefined) => (v && v.length ? Math.max(...v) - Math.min(...v) : 0)
  const slotIds: string[] = []
  const TEXT_ANIMS = ['fadeIn', 'slideUp', 'slideLeft', 'pop', 'zoomIn', 'typewriter', 'shake', 'bounce', 'wave', 'trackingIn', 'rotateIn', 'blurIn']
  const aiTexts: { k: number; text: NonNullable<TemplateSpec['segments'][number]['text']>; start: number; end: number }[] = []
  t.segments.forEach((s, k) => {
    const seg = a.segments[k]
    const id = uid('clip')
    slotIds[k] = id
    const len = Math.max(0.05, seg.end - seg.start)
    // speed: measured ramp of the content; footage in heavy slow motion (where no ramp can be
    // seen) gets the editor's recipe — slow clip that decelerates 100% → 50% (Twixtor ramp)
    const { preset: vel, intensity: vInt, baseSpeed } = shotVelocity(s, a, k)
    doc.clips.push({
      ...makeClipBase(tSlots.id, `Slot ${k + 1} · ${s.slotHint}`, seg.start, len), id, kind: 'solid', color: SLOT_COLORS[k % SLOT_COLORS.length], label: 8,
      templateSlot: { index: k, role: s.role, hint: s.slotHint, velocity: vel, velocityIntensity: vInt, ...(baseSpeed ? { baseSpeed } : {}) },
    } as Clip)
    const mm = a.motion?.[k]
    const shakeOn = !!mm && (mm.shakeOn ?? mm.shake > 1.5)
    const measured = !!mm && (mm.travel > 6 || Math.abs(mm.zoom) > 0.02 || shakeOn || range(mm.rot) > 0.5)
    if (measured && mm) {
      // the real camera move of the reference, frame by frame (pan + zoom + shake)
      const idx = decimate(mm.t, 240)
      const kf = (vals: number[]) => idx.map(i => ({ time: Math.min(len, mm.t[i]), value: +vals[i].toFixed(3), easing: 'linear' as const }))
      // smooth measurement noise; tiny zoom drift is noise, not a real zoom (caused random zooms)
      const smooth = (v: number[], r = 2) => v.map((_, i) => { let a = 0, n = 0; for (let k = Math.max(0, i - r); k <= Math.min(v.length - 1, i + r); k++) { a += v[k]; n++ } return a / n })
      const realZoom = Math.abs(mm.zoom) > 0.03
      const sc = realZoom ? smooth(mm.scale).map(v => Math.max(0.2, v)) : mm.scale.map(() => 1)
      const realPan = mm.travel > 6 || shakeOn
      const xs = realPan ? (shakeOn ? mm.x : smooth(mm.x)) : mm.x.map(() => 0)
      const ys = realPan ? (shakeOn ? mm.y : smooth(mm.y)) : mm.y.map(() => 0)
      const realRot = range(mm.rot) > 0.5
      // edges: scale the layer just enough that a pan / zoom-out / rotation never shows the border
      // (mirrored Motion Tile looked like a kaleidoscope); the move itself is kept as measured
      const xs0 = realPan ? (shakeOn ? mm.x : smooth(mm.x)) : [0], ys0 = realPan ? (shakeOn ? mm.y : smooth(mm.y)) : [0]
      const off = Math.max(...xs0.map(v => Math.abs(v) / W), ...ys0.map(v => Math.abs(v) / H)) * 2
      const rotPad = realRot && mm.rot ? Math.sin(Math.min(0.6, Math.max(...mm.rot.map(Math.abs)) * Math.PI / 180)) * 1.2 : 0
      const cover = Math.min(1.6, (1 + off + rotPad) / Math.min(1, ...sc))
      if (cover > 1.001) for (let q = 0; q < sc.length; q++) sc[q] *= cover
      if (realPan) ops.push({ op: 'add_keyframes', clipId: id, property: 'x', keyframes: kf(xs) })
      if (realPan) ops.push({ op: 'add_keyframes', clipId: id, property: 'y', keyframes: kf(ys) })
      if (realZoom || sc.some(v => Math.abs(v - 1) > 0.001)) ops.push({ op: 'add_keyframes', clipId: id, property: 'scale', keyframes: kf(sc) })
      if (realRot && mm.rot) ops.push({ op: 'add_keyframes', clipId: id, property: 'rotation', keyframes: kf(smooth(mm.rot).map(v => ROT_SIGN * v)) })
      // motion blur on every fast move (3D layer + motion blur switch in AE), not only shakes
      if (shakeOn || (mm.peakSpeed ?? 0) > 6) ops.push({ op: 'motion_blur_from_motion', clipId: id })
    } else if (!mm) {
      // no measurement at all: fall back to the AI's guess
      if (s.camera.type !== 'none') ops.push({ op: 'camera_move', clipId: id, type: s.camera.type, intensity: s.camera.intensity })
      if (s.shake > 0.05) ops.push({ op: 'impact_shake', clipId: id, atTime: seg.start, intensity: s.shake, duration: Math.min(len, 0.25 + 0.2 * s.shake) })
    }
    for (const e of s.effects) ops.push({ op: 'apply_effect', clipId: id, effect: e.type, params: e.params })
    // measured overlays are rebuilt below at their real place and time
    if (s.text?.content && !overlayOn(seg.start, seg.end)) aiTexts.push({ k, text: s.text, start: seg.start, end: seg.end })
  })
  // text the AI read in the frames (no measured box): where / how big it said, the same words
  // over consecutive shots as ONE layer (a signature stays put through the cuts)
  for (let i = 0; i < aiTexts.length;) {
    const q = aiTexts[i]
    let j = i
    while (j + 1 < aiTexts.length && aiTexts[j + 1].text.content === q.text.content && Math.abs(aiTexts[j + 1].start - aiTexts[j].end) < 0.05) j++
    const content = q.text.content.slice(0, 80)
    const sz = (q.text.size ?? 'small').toLowerCase(), pos = (q.text.position ?? 'center').toLowerCase()
    const size = Math.round(Math.max(14, Math.min(H * (sz.startsWith('l') ? 0.1 : sz.startsWith('m') ? 0.06 : 0.035), W * 0.9 / Math.max(1, content.length * 0.6))))
    const glowOn = q.text.glow ?? sz.startsWith('s')
    const anim = TEXT_ANIMS.includes(q.text.animation ?? '') ? q.text.animation! : 'none'
    const tid = uid('clip')
    doc.clips.push({
      ...makeClipBase(tText.id, content.slice(0, 24), q.start, Math.max(0.2, aiTexts[j].end - q.start)), id: tid, kind: 'text',
      x: 0, y: Math.round((pos.startsWith('t') ? 0.36 : pos.startsWith('b') ? -0.36 : 0) * H),
      text: {
        content, font: 'Arial, sans-serif', size, color: '#ffffff', strokeColor: '#000000', strokeWidth: 0, weight: 800, align: 'center', letterSpacing: sz.startsWith('s') ? Math.round(size * 0.15) : 0,
        shadow: true, shadowColor: '#000000', shadowBlur: Math.round(size * 0.3), shadowOffsetX: 0, shadowOffsetY: Math.round(size * 0.08),
        animation: anim as TextClip['text']['animation'], animationDuration: 0.3,
      },
    } as TextClip)
    if (glowOn) ops.push({ op: 'apply_effect', clipId: tid, effect: 'glow', params: { threshold: 0.3, intensity: 1.3, radius: Math.max(8, Math.round(size * 0.25)) } })
    i = j + 1
  }
  // text overlays measured in the reference: same box, same time, glow when it glows
  for (const o of texts) {
    const at = (x: { i: number }) => a.segments[x.i]
    const own = t.segments.find(x => x.text?.content && at(x) && at(x).start <= o.start + 0.05 && o.start < at(x).end)
      ?? t.segments.find(x => x.text?.content && at(x) && at(x).start < o.end && at(x).end > o.start)
    const content = (own?.text?.content ?? '').slice(0, 80)
    // no words read, or a watermark / handle (TikTok, @user): nothing to rebuild
    if (!content.trim() || /@|tiktok|instagram|capcut|\.com|_oficial|official/i.test(content)) continue
    const bw = (o.box[2] - o.box[0]) * W, bh = (o.box[3] - o.box[1]) * H
    // glow: measured, or seen by the AI in the frames (a black drop shadow hides it from the measure)
    const glowOn = o.glow > 0.05 || own?.text?.glow === true
    const caps = !/[a-z]/.test(content), desc = /[gjpqy]/.test(content)
    let size = Math.round(Math.max(12, Math.min(bh * 0.68, bw / Math.max(1, content.length * 0.58))))
    let cx = (o.box[0] + o.box[2]) / 2, cy = (o.box[1] + o.box[3]) / 2, lift = 0
    if (o.ink) {
      // from the letters' own height: capitals ≈ 0.72 of the size, + descenders, + what the glow
      // (the one added below) spreads them by; their middle sits above the layer's anchor
      const ih = (o.ink[3] - o.ink[1]) * H, k = (caps ? 0.72 : desc ? 0.93 : 0.74) + (glowOn ? 0.23 : 0)
      size = Math.round(Math.max(12, Math.min(ih / k, bw / Math.max(1, content.length * 0.5))))
      cx = (o.ink[0] + o.ink[2]) / 2; cy = (o.ink[1] + o.ink[3]) / 2; lift = (caps ? 0.09 : 0.04) * size
    }
    const tid = uid('clip')
    doc.clips.push({
      ...makeClipBase(tText.id, content.slice(0, 24), o.start, Math.max(0.2, o.end - o.start)), id: tid, kind: 'text',
      x: Math.round((cx - 0.5) * W), y: Math.round((0.5 - cy) * H - lift),
      text: {
        content, font: 'Arial, sans-serif', size, color: '#ffffff', strokeColor: '#000000', strokeWidth: 0, weight: 800, align: 'center', letterSpacing: 0,
        shadow: true, shadowColor: '#000000', shadowBlur: Math.round(size * 0.3), shadowOffsetX: 0, shadowOffsetY: Math.round(size * 0.08),
        animation: 'none', animationDuration: 0.3,
      },
    } as TextClip)
    if (glowOn) ops.push({ op: 'apply_effect', clipId: tid, effect: 'glow', params: { threshold: 0.3, intensity: 1.3, radius: Math.max(8, Math.round(size * 0.25)) } })
  }
  // transitions measured frame by frame → adjustment layers with keyframed effects
  if (a.transitions?.length) {
    const tTr = tr('adjustment', 'Transitions', 36)
    doc.tracks.splice(doc.tracks.indexOf(tSlots), 0, tTr)
    const F = 1 / (a.fps || 30)
    const NAME: Record<MeasuredTransition['type'], string> = { slide_bounce: 'Slide + bounce', flash: 'Flash', blur: 'Blur', lens_blur_pulse: 'Lens blur pulse', dissolve: 'Dissolve', invert: 'Invert', glitch: 'Glitch' }
    for (const x of a.transitions) {
      // dissolves are built on the slots themselves (overlap + fade), see above
      if (x.type === 'dissolve') continue
      // white ADDED on top: a white solid in Add with the measured opacity per frame
      if (x.white?.length) {
        const ws = Math.max(0, x.white[0].t), wl = Math.max(2 * F, Math.min(a.duration, x.white[x.white.length - 1].t + F) - ws)
        doc.clips.push({
          ...makeClipBase(tFlash.id, 'Flash', ws, wl), kind: 'solid', color: '#ffffff', blendMode: 'add', label: 2,
          keyframes: [{ property: 'opacity', keyframes: [...x.white.map(q => ({ id: uid('kf'), time: +(q.t - ws).toFixed(4), value: Math.max(0, Math.min(1, q.v)), easing: 'linear' as const })), { id: uid('kf'), time: +wl.toFixed(4), value: 0, easing: 'linear' as const }] }],
        } as Clip)
        if (!x.blur?.length && !x.exposure?.length && !x.offsetX?.length && !x.offsetY?.length) continue
      }
      const st = Math.max(0, x.start), len = Math.max(2 * F, Math.min(a.duration, x.end + F) - st)
      const id = uid('clip')
      doc.clips.push({ ...makeClipBase(tTr.id, NAME[x.type], st, len), id, kind: 'adjustment', affectCount: 0, label: defaultLabel('adjustment') } as Clip)
      const rel = (keys: CurveKey[], f: (v: number) => number) => {
        // (a key on the layer's first frame can sit a hair before its start, rounded to the ms)
        const out = keys.map(q => ({ time: +(q.t - st).toFixed(4), value: +f(q.v).toFixed(3), easing: 'linear' as const })).filter(q => q.time >= -F / 2 && q.time <= len + 1e-6).map(q => ({ ...q, time: Math.max(0, q.time) }))
        // settle to rest at the end of the layer
        if (out.length && out[out.length - 1].time < len - F / 2) out.push({ time: +len.toFixed(4), value: 0, easing: 'linear' })
        return out
      }
      if (x.type === 'invert') {
        // a negative of the picture for its exact frames
        ops.push({ op: 'apply_effect', clipId: id, effect: 'impact_flash', params: { amount: 1, mode: 1 } })
        continue
      }
      if (x.type === 'glitch') {
        const kk = (v0: number) => [{ time: 0, value: v0, easing: 'linear' as const }, { time: +len.toFixed(4), value: 0, easing: 'linear' as const }]
        ops.push({ op: 'apply_effect', clipId: id, effect: 'glitch', params: { amount: 0.6, speed: 14, blockSize: 28 }, paramKeyframes: { amount: kk(0.8) } })
        // the RGB split measured frame by frame when the reference shows one
        const sk = x.split?.length ? rel(x.split, v => Math.min(40, v)) : kk(14)
        ops.push({ op: 'apply_effect', clipId: id, effect: 'rgb_split', params: { amount: 10, angle: 0 }, paramKeyframes: { amount: sk } })
        continue
      }
      let offX = x.offsetX, offY = x.offsetY
      let slide = offY ?? offX
      if (!slide?.length && x.type === 'slide_bounce' && x.axis && x.cut !== null) {
        // shift too small to measure (hidden by the smear and the flash): the editor's curve
        // (S_BlurMoCurves shift -400 → 75 → -20 → 5 → 0 on a 1080 comp), along the measured axis
        const side = x.axis === 'x' ? W : H, c = x.cut
        const keys: CurveKey[] = [[-F, -0.37], [0, 0.069], [0.092, -0.019], [0.2, 0.005], [0.35, 0]].map(([dt, v]) => ({ t: +(c + dt).toFixed(4), v: v * side }))
        slide = keys
        if (x.axis === 'x') offX = keys; else offY = keys
      }
      if (slide?.length) {
        const pk: Record<string, { time: number; value: number; easing: 'linear' }[]> = {}
        if (offX) pk.shiftX = rel(offX, v => v / W * 100)
        if (offY) pk.shiftY = rel(offY, v => v / H * 100)
        ops.push({ op: 'apply_effect', clipId: id, effect: 'offset', params: { shiftX: 0, shiftY: 0, wrap: 1 }, paramKeyframes: pk })
      }
      // measured stops are linear (AE's Exposure); our Exposure multiplies the display values:
      // 1 of ours = 2.2 linear stops (passing them as they were blew bright clips out)
      if (x.exposure?.length) ops.push({ op: 'apply_effect', clipId: id, effect: 'exposure', params: { stops: 0 }, paramKeyframes: { stops: rel(x.exposure, v => Math.max(-3, Math.min(3, v / LIN_STOPS_PER_ENGINE_STOP))) } })
      // measured blur ≈ the blur's sigma in comp px; our Gaussian Blur radius is ≈ 2.3 sigma and a
      // Directional Blur amount ≈ 5 sigma (calibrated by rendering known blurs and measuring them)
      if (x.blur?.length && (x.type === 'lens_blur_pulse' || x.blurAngle === -1)) {
        ops.push({ op: 'apply_effect', clipId: id, effect: 'gaussian_blur', params: { amount: 0 }, paramKeyframes: { amount: rel(x.blur, v => Math.min(40, v * GAUSS_PER_SIGMA)) } })
      } else if (x.blur?.length) {
        ops.push({ op: 'apply_effect', clipId: id, effect: 'directional_blur', params: { amount: 0, angle: x.blurAngle ?? 90 }, paramKeyframes: { amount: rel(x.blur, v => Math.min(60, v * DIR_PER_SIGMA)) } })
      } else if (slide?.length) {
        // no blur measured: smear along the slide from its speed (the BCC directional blur of the recipe)
        const sp: CurveKey[] = slide.map((q, i) => ({ t: q.t, v: Math.abs(q.v - (slide[i - 1]?.v ?? 0)) * 0.6 }))
        ops.push({ op: 'apply_effect', clipId: id, effect: 'directional_blur', params: { amount: 0, angle: offY ? 90 : 0 }, paramKeyframes: { amount: rel(sp, v => Math.min(60, v)) } })
      }
    }
  }
  // white flashes: measured ones + shots that start with a flash
  const flashTimes: number[] = []
  for (const x of [...a.flashes, ...(a.exact ? [] : t.segments.filter(s => s.flashIn).map(s => a.segments[s.i]?.start ?? 0))].sort((p, q) => p - q)) {
    if (!flashTimes.length || x - flashTimes[flashTimes.length - 1] > 0.15) flashTimes.push(+x.toFixed(3)) // one flash per moment
  }
  for (const ft of flashTimes) {
    const d = Math.min(0.22, Math.max(0.05, a.duration - ft))
    doc.clips.push({
      ...makeClipBase(tFlash.id, 'Flash', ft, d), kind: 'solid', color: '#ffffff', blendMode: 'add', label: 2,
      keyframes: [{ property: 'opacity', keyframes: [{ id: uid('kf'), time: 0, value: 1, easing: 'linear' }, { id: uid('kf'), time: d, value: 0, easing: 'easeOut' }] }],
    } as Clip)
  }
  // global look
  if (t.global.effects.length) {
    const gid = uid('clip')
    doc.clips.push({ ...makeClipBase(tFx.id, 'Global look', 0, a.duration), id: gid, kind: 'adjustment', affectCount: 0, label: defaultLabel('adjustment') } as Clip)
    for (const e of t.global.effects) ops.push({ op: 'apply_effect', clipId: gid, effect: e.type, params: e.params })
  }
  // dissolves: the incoming slot starts earlier and fades in over the outgoing one, which
  // keeps playing to the end of the dissolve (the cut is where the mix passes 50 %)
  for (const x of a.transitions ?? []) {
    if (x.type !== 'dissolve' || x.cut === null) continue
    const k = a.segments.findIndex(sg => Math.abs(sg.start - x.cut!) < 1.5 / (a.fps || 30))
    if (k <= 0 || !slotIds[k] || !slotIds[k - 1]) continue
    const inc = doc.clips.find(c => c.id === slotIds[k]), out = doc.clips.find(c => c.id === slotIds[k - 1])
    if (!inc || !out) continue
    const lead = Math.max(0, Math.min(x.cut - x.start, inc.start - out.start - 0.05))
    const tail = Math.max(0, Math.min(x.end - x.cut, inc.duration - 0.05))
    inc.start = +(inc.start - lead).toFixed(4); inc.duration = +(inc.duration + lead).toFixed(4)
    out.duration = +(out.duration + tail).toFixed(4)
    for (const o of ops) if (o.op === 'add_keyframes' && o.clipId === inc.id) o.keyframes = o.keyframes.map(q => ({ ...q, time: +(q.time + lead).toFixed(4) }))
    ops.push({ op: 'add_keyframes', clipId: inc.id, property: 'opacity', keyframes: [{ time: 0, value: 0, easing: 'linear' }, { time: +(lead + tail).toFixed(4), value: 1, easing: 'linear' }] })
  }
  const r = executeOperations(doc, ops)
  return r.doc
}

// ================================================================ 4. fill

/** Put the user's clips into the template slots (round-robin, random in-points). Returns how many slots were filled. */
export function fillTemplate(doc: ProjectDoc, clipAssets: AssetMeta[], opts: { shuffle?: boolean } = {}): { doc: ProjectDoc; filled: number } {
  const slots = doc.clips.filter(c => c.templateSlot).sort((x, y) => x.start - y.start)
  if (!slots.length || !clipAssets.length) return { doc, filled: 0 }
  const pool = opts.shuffle ? [...clipAssets].sort(() => Math.random() - 0.5) : clipAssets
  const d: ProjectDoc = JSON.parse(JSON.stringify(doc))
  const ops: AIOperation[] = []
  slots.forEach((slot, k) => {
    const a = pool[k % pool.length]
    const c = d.clips.find(x => x.id === slot.id)!
    const bs = c.templateSlot!.baseSpeed
    const sp = bs ?? (c.templateSlot!.velocity !== 'none' ? 1.6 : 1) // velocity ramps eat more source
    const need = c.duration * sp
    const room = Math.max(0, (a.duration || need) - need)
    const inPoint = a.kind === 'video' ? +(room * (opts.shuffle ? Math.random() : 0.35)).toFixed(3) : 0
    const base = { ...c } as Record<string, unknown>
    delete base.color; delete base.assetId; delete base.inPoint; delete base.timeRemap
    const next = (a.kind === 'image'
      ? { ...base, kind: 'image', assetId: a.id, timeRemap: null }
      : { ...base, kind: 'video', assetId: a.id, inPoint, tracking: null, trackingTarget: null, timeRemap: null, ...(bs ? { speed: bs } : {}) }) as unknown as Clip
    d.clips[d.clips.indexOf(c)] = next
    if (a.kind === 'video' && next.templateSlot!.velocity !== 'none') ops.push({ op: 'apply_velocity_preset', clipId: c.id, preset: next.templateSlot!.velocity, intensity: next.templateSlot!.velocityIntensity })
  })
  const r = ops.length ? executeOperations(d, ops).doc : d
  return { doc: r, filled: slots.length }
}

/** Put a slot back to its placeholder look. */
export function clearTemplate(doc: ProjectDoc): ProjectDoc {
  const d: ProjectDoc = JSON.parse(JSON.stringify(doc))
  d.clips = d.clips.map(c => {
    if (!c.templateSlot || c.kind === 'solid') return c
    const base = { ...c } as Record<string, unknown>
    delete base.assetId; delete base.inPoint; delete base.tracking; delete base.trackingTarget
    return { ...base, kind: 'solid', color: SLOT_COLORS[c.templateSlot.index % SLOT_COLORS.length], timeRemap: null } as unknown as Clip
  })
  return d
}

// ================================================================ library

export interface SavedTemplate { id: string; savedAt: number; spec: TemplateSpec; analysis: Omit<EditAnalysis, 'frames'>; ref: AssetMeta }
const LS = 'anime-studio:ai-templates'
export function listTemplates(): SavedTemplate[] { try { return JSON.parse(localStorage.getItem(LS) || '[]') } catch { return [] } }
export function saveTemplate(spec: TemplateSpec, a: EditAnalysis, ref: AssetMeta): SavedTemplate {
  const { frames: _f, ...analysis } = a
  const item: SavedTemplate = { id: uid('tpl'), savedAt: Date.now(), spec, analysis, ref: { ...ref, thumbnails: ref.thumbnails?.slice(0, 1) } }
  const all = [item, ...listTemplates()].slice(0, 30)
  try { localStorage.setItem(LS, JSON.stringify(all)) } catch { /* full */ }
  return item
}
export function deleteTemplate(id: string) { try { localStorage.setItem(LS, JSON.stringify(listTemplates().filter(t => t.id !== id))) } catch { } }

/**
 * Second opinion: the compare & correct loop only tunes numbers. For scenes still off after it,
 * Claude sees the measured differences (and the reference frames of those shots) and fixes the
 * STRUCTURE of the spec: missing / wrong effects, speed, shake, flashes, camera type.
 */
export async function reviseTemplate(
  spec: TemplateSpec, a: EditAnalysis,
  failing: { i: number; start: number; end: number; score: number; off: { label: string; ref: number; got: number }[] }[],
  tried: string[] = [], signal?: AbortSignal,
): Promise<TemplateSpec> {
  const ids = new Set(failing.map(f => f.i))
  const content: Anthropic.ContentBlockParam[] = [
    { type: 'text', text: `CURRENT TEMPLATE (already built and rendered):\n${JSON.stringify(spec)}` },
    { type: 'text', text: `SCENES STILL DIFFERENT FROM THE REFERENCE after automatic number tuning (ref = reference, got = our render):\n${JSON.stringify(failing)}` },
    { type: 'text', text: `MEASURED CAMERA OF THE REFERENCE per shot (shakePx = shake RMS in px, travelPx, zoomChange):\n${JSON.stringify(failing.map(f => ({ i: f.i, ...(a.motion?.[f.i] ? { shakePx: a.motion[f.i]!.shake, travelPx: a.motion[f.i]!.travel, zoomChange: a.motion[f.i]!.zoom } : {}), flashes: a.flashes.filter(t => t >= f.start && t < f.end) })))}` },
    ...(tried.length ? [{ type: 'text' as const, text: `EARLIER CORRECTION ROUNDS: ${tried.join('; ')}. If a round got worse, try a different fix than that one.` }] : []),
  ]
  for (const f of a.frames.filter(f => ids.has(f.seg)).slice(0, 24)) {
    content.push({ type: 'text', text: `reference shot ${f.seg} · ${f.pos} · t=${f.at}s` })
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpeg } })
  }
  content.push({ type: 'text', text: `How to read the differences:
- Shake / camera off: "shake" is 0..1 (≈ shakePx/20); if got < ref raise it proportionally, if got > ref lower it. Travel → camera.type pan/push and intensity; zoom → camera zoom_in/zoom_out with intensity ≈ |zoomChange|*4.
- Flash off: flashIn true ONLY on shots that contain a reference flash time listed above; set flashIn false everywhere else (a got flash with no reference flash means remove it).
- Blur / glow / aberration / sharpness off: add, remove or scale the matching effect from the catalog (directional/motion blur, glow, chromatic aberration, sharpen) with params proportional to ref/got.
- Brightness / contrast / colour off: adjust or add the colour effects.
Fix ONLY those scenes so the rebuilt edit matches the reference: add the effects/flashes/shake/speed/camera that are missing, remove what the reference does not have, correct intensities. Keep every other segment exactly as it is. Answer ONLY with the full corrected template JSON, same shape, no markdown.` })
  const raw = await askClaude({ kind: 'template', system: SYSTEM + catalog(), messages: [{ role: 'user', content }], maxTokens: 32000, signal })
  const i0 = raw.indexOf('{'), i1 = raw.lastIndexOf('}')
  if (i0 < 0 || i1 <= i0) throw new Error('Claude no devolvió la corrección.')
  const r = TemplateZ.safeParse(parseLooseJSON(raw.slice(i0, i1 + 1)))
  if (!r.success) throw new Error('Corrección con formato inválido.')
  return sanitize(r.data, a)
}

/** JSON from smaller models: strip code fences, comments, trailing commas; add missing commas between values. */
function parseLooseJSON(t: string): unknown {
  try { return JSON.parse(t) } catch { /* repair below */ }
  const fixed = t
    .replace(/```(?:json)?/g, '')
    .replace(/\/\/[^\n"]*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/([}\]"\d]|true|false|null)\s*\n\s*(?=["{\[])/g, '$1,\n')
  return JSON.parse(fixed)
}

/** Drop the platform end screen (TikTok logo / search bar) at the end: it is not part of the edit. */
export function trimEndCard<A extends { segments: { start: number; end: number }[]; duration: number }>(spec: TemplateSpec, a: A): { spec: TemplateSpec; a: A } {
  let k = spec.segments.length
  while (k > 1 && /endcard|end ?card/i.test(spec.segments[k - 1].role ?? '')) k--
  if (k === spec.segments.length) return { spec, a }
  const end = a.segments[k - 1]?.end ?? a.duration
  return { spec: { ...spec, segments: spec.segments.slice(0, k) }, a: { ...a, segments: a.segments.slice(0, k), duration: end } }
}
