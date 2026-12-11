/**
 * Plantilla IA · "looks" editor
 *
 * One owner per decision:
 *  - MEASURED by the app (never touched here): cuts, clip windows, camera moves / shakes / zooms,
 *    flashes, transitions, speed / Twixtor, colour, text overlays.
 *  - Decided by the AI (this file): the LOOKS that pixels cannot measure reliably — glow, RGB split,
 *    halftone dots, grain, VHS, glitch, speed lines, blur accents… picked from a CLOSED list with
 *    three strengths and an animation shape. The app turns them into effect parameters.
 *
 * The AI sees each reference shot with big frames (start / middle / end) plus a 100 % crop of the
 * middle frame (grain, dots and scanlines are invisible in thumbnails), in batches so no request
 * goes over the server's image limit. Then every look is VERIFIED: the shot is rendered with and
 * without the AI's looks and compared with the reference (blur, glow, aberration, contrast); a
 * look that takes the shot further from the reference is removed.
 */
import type { AssetMeta, Clip, ProjectDoc, EffectInstance } from '@/lib/engine/types'
import { uid, makeClipBase, defaultLabel } from '@/lib/engine/types'
import { defaultParams, EFFECT_MAP } from '@/lib/engine/effects'
import { askClaude } from './aiClient'
import * as aiClient from './aiClient'
import type { EditAnalysis } from './editTemplate'
import { frameStats, type FrameStats } from './templateMatch'

type Progress = (phase: string, progress: number) => void
type Img = { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg'; data: string } }
type Block = Img | { type: 'text'; text: string }

const BATCH = 8          // shots per request (2 images each → 16 images, far below the server cap)
const FRAME_W = 320      // width of each frame in the shot strip
const CROP = 256         // 100 % crop of the middle frame (texture: grain, dots, scanlines)
const AI_TAG = 'ai-look'

// ------------------------------------------------------------------ the closed list of looks

type S = 1 | 2 | 3
interface Look { effect: string; desc: string; main: string; p: (s: S) => Record<string, number> }
const pick = (s: S, v: [number, number, number]) => v[s - 1]
export const LOOKS: Record<string, Look> = {
  glow:          { effect: 'glow', main: 'intensity', desc: 'soft white glow around bright areas', p: s => ({ threshold: pick(s, [0.65, 0.55, 0.45]), intensity: pick(s, [0.45, 0.85, 1.4]), radius: pick(s, [12, 20, 32]) }) },
  neon_glow:     { effect: 'sx_deep_glow', main: 'intensity', desc: 'strong coloured bloom / neon halo', p: s => ({ threshold: 0.55, intensity: pick(s, [0.8, 1.6, 2.8]), radius: pick(s, [16, 30, 48]) }) },
  bloom:         { effect: 'soft_bloom', main: 'intensity', desc: 'dreamy hazy bloom over the whole image', p: s => ({ threshold: 0.6, intensity: pick(s, [0.35, 0.7, 1.3]) }) },
  rgb_split:     { effect: 'rgb_split', main: 'amount', desc: 'red/blue channels offset sideways (hard colour fringes)', p: s => ({ amount: pick(s, [4, 10, 22]) }) },
  chromatic:     { effect: 'sx_chroma', main: 'amount', desc: 'thin colour fringes growing toward the edges (lens aberration)', p: s => ({ amount: pick(s, [0.004, 0.01, 0.022]) }) },
  zoom_blur:     { effect: 'zoom_blur', main: 'amount', desc: 'radial streak blur from the centre (fast zoom feel)', p: s => ({ amount: pick(s, [6, 14, 28]) }) },
  motion_blur:   { effect: 'directional_blur', main: 'amount', desc: 'directional smear in one direction', p: s => ({ amount: pick(s, [4, 10, 20]) }) },
  soft_blur:     { effect: 'gaussian_blur', main: 'amount', desc: 'the whole image out of focus', p: s => ({ amount: pick(s, [2, 5, 10]) }) },
  soft_focus:    { effect: 'sx_soft_focus', main: 'amount', desc: 'sharp image with a soft diffused glow (Pro-Mist)', p: s => ({ radius: 10, amount: pick(s, [0.3, 0.6, 1]) }) },
  sharpen:       { effect: 'sharpen', main: 'amount', desc: 'crisp, over-sharpened line art', p: s => ({ amount: pick(s, [0.3, 0.6, 1]) }) },
  grain:         { effect: 'film_grain', main: 'amount', desc: 'fine moving film grain / noise', p: s => ({ amount: pick(s, [0.05, 0.1, 0.18]), size: 1.2 }) },
  vignette:      { effect: 'vignette', main: 'amount', desc: 'darker corners', p: s => ({ amount: pick(s, [0.4, 0.8, 1.4]), softness: 50 }) },
  halftone_dots: { effect: 'pro_halftone', main: 'mix', desc: 'a dot screen over a still-COLOURED image', p: s => ({ size: pick(s, [6, 8, 12]), color: 1, mix: pick(s, [0.15, 0.3, 0.5]) }) },
  manga_bw:      { effect: 'halftone', main: 'amount', desc: 'the shot becomes a BLACK & WHITE manga page', p: s => ({ amount: pick(s, [0.35, 0.55, 0.8]) }) },
  vhs:           { effect: 'sx_vhs', main: 'amount', desc: 'analog VHS tape: bleeding colour, noise bands', p: s => ({ amount: pick(s, [0.25, 0.45, 0.7]) }) },
  scanlines:     { effect: 'sx_scanlines_pro', main: 'mix', desc: 'thin horizontal TV lines', p: s => ({ mix: pick(s, [0.25, 0.45, 0.7]) }) },
  glitch:        { effect: 'sx_glitch', main: 'amount', desc: 'digital blocks displaced / torn', p: s => ({ amount: pick(s, [0.15, 0.3, 0.55]) }) },
  strobe:        { effect: 'sx_strobe_rgb', main: 'amount', desc: 'flickering RGB strobe frames', p: s => ({ amount: pick(s, [0.3, 0.5, 0.8]) }) },
  speed_lines:   { effect: 'speed_lines', main: 'intensity', desc: 'anime speed lines toward the centre', p: s => ({ intensity: pick(s, [0.25, 0.45, 0.7]) }) },
  impact_frame:  { effect: 'sx_speed_burst', main: 'amount', desc: 'inverted black/white anime impact frame with radial lines', p: s => ({ amount: 1, lines: pick(s, [0.4, 0.7, 1]) }) },
  light_leak:    { effect: 'sx_light_leak', main: 'intensity', desc: 'warm moving light leak from a side', p: s => ({ intensity: pick(s, [0.35, 0.6, 1]) }) },
  light_rays:    { effect: 'sx_light_rays', main: 'intensity', desc: 'god rays streaming from bright areas', p: s => ({ intensity: pick(s, [0.6, 1.2, 2]) }) },
  echo:          { effect: 'motion_echo', main: 'intensity', desc: 'ghost trails of previous frames', p: s => ({ intensity: pick(s, [0.4, 0.7, 1]) }) },
  choppy:        { effect: 'posterize_time', main: 'fps', desc: 'stuttery low frame rate (on twos / threes)', p: s => ({ fps: pick(s, [18, 12, 8]) }) },
  shockwave:     { effect: 'sx_shockwave', main: 'strength', desc: 'ring-shaped distortion wave', p: s => ({ strength: pick(s, [0.03, 0.06, 0.1]) }) },
  dust:          { effect: 'sx_dust_scratches', main: 'mix', desc: 'old film dust and scratches', p: s => ({ mix: pick(s, [0.3, 0.5, 0.8]) }) },
}
const ANIMS = ['constant', 'punch', 'pulse_beats', 'fade_in', 'fade_out'] as const
type Anim = typeof ANIMS[number]
for (const k of Object.keys(LOOKS)) if (!EFFECT_MAP[LOOKS[k].effect]) delete LOOKS[k] // a build without that effect

// ------------------------------------------------------------------ frames for the AI

function seek(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise(res => {
    let done = false
    const fin = () => { if (done) return; done = true; clearTimeout(cap); v.removeEventListener('seeked', fin); res() }
    const cap = setTimeout(fin, 3000)
    v.addEventListener('seeked', fin)
    v.currentTime = Math.min(Math.max(0, (v.duration || 1e9) - 0.01), t)
  })
}

async function openRef(ref: AssetMeta): Promise<HTMLVideoElement> {
  const { mediaManager } = await import('@/lib/media/mediaManager')
  const v = document.createElement('video')
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'
  v.src = mediaManager.urlOf(ref.id) || ref.proxyUrl || ref.url || ''
  await new Promise<void>((res, rej) => { v.onloadeddata = () => res(); v.onerror = () => rej(new Error('No se pudo abrir el template')); v.load() })
  return v
}

const jpeg = (c: HTMLCanvasElement, q = 0.82) => c.toDataURL('image/jpeg', q).split(',')[1]
const img = (data: string): Img => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })
const shotTimes = (s: { start: number; end: number }) => {
  const len = Math.max(0.04, s.end - s.start), e = Math.min(0.06, len * 0.15)
  return [s.start + e, (s.start + s.end) / 2, s.end - e]
}

/** Per shot: a strip of 3 frames (start/mid/end) + a 100 % crop of the middle frame. */
async function refViews(ref: AssetMeta, segs: { start: number; end: number }[], cancelled: () => boolean): Promise<{ strip: string; crop: string }[]> {
  const v = await openRef(ref)
  const vw = v.videoWidth || 1080, vh = v.videoHeight || 1920
  const fh = Math.round(FRAME_W * vh / vw)
  const out: { strip: string; crop: string }[] = []
  try {
    for (const s of segs) {
      const strip = document.createElement('canvas'); strip.width = FRAME_W * 3; strip.height = fh
      const sx = strip.getContext('2d')!
      const crop = document.createElement('canvas'); crop.width = CROP; crop.height = CROP
      const ts = shotTimes(s)
      for (let i = 0; i < 3; i++) {
        if (cancelled()) throw new Error('Cancelled')
        await seek(v, ts[i])
        sx.drawImage(v, i * FRAME_W, 0, FRAME_W, fh)
        if (i === 1) crop.getContext('2d')!.drawImage(v, (vw - CROP) / 2, (vh - CROP) / 2, CROP, CROP, 0, 0, CROP, CROP)
      }
      out.push({ strip: jpeg(strip), crop: jpeg(crop, 0.9) })
    }
  } finally { v.removeAttribute('src'); v.load() }
  return out
}

// ------------------------------------------------------------------ doc helpers

function layerAt(doc: ProjectDoc, s: { start: number; end: number }): Clip | null {
  const mid = (s.start + s.end) / 2
  const c = doc.clips.filter(c => (c.kind === 'precomp' || c.kind === 'video' || c.kind === 'image') && !c.templateSlot && c.start <= mid && c.start + c.duration > mid)
  c.sort((a, b) => Math.abs(a.start - s.start) - Math.abs(b.start - s.start))
  return c[0] ?? null
}

const isAiLook = (e: EffectInstance) => (e as EffectInstance & { matchTag?: string }).matchTag === AI_TAG

/** What the app already measured and built for shot k — the AI must not redo it. */
function measuredFacts(a: Omit<EditAnalysis, 'frames'>, k: number, layer: Clip | null): string {
  const s = a.segments[k], f: string[] = []
  const m = a.motion?.[k]
  if (m) {
    if (m.shakeOn ?? m.shake > 1.5) f.push(`shake ${m.shake.toFixed(1)}px`)
    if (Math.abs(m.zoom) > 0.03) f.push(`zoom ${m.zoom > 0 ? '+' : ''}${Math.round(m.zoom * 100)}%`)
    if (m.travel > 6) f.push(`pan ${Math.round(m.travel)}px`)
  }
  if (a.flashes.some(t => t >= s.start - 0.05 && t < s.end)) f.push('white flash')
  const tr = (a.transitions ?? []).filter(t => t.start < s.end && t.end > s.start).map(t => t.type)
  if (tr.length) f.push(`transition ${[...new Set(tr)].join('/')}`)
  if (a.speed?.[k]?.frozen) f.push('slow motion')
  const fx = (layer?.effects ?? []).filter(e => !isAiLook(e) && EFFECT_MAP[e.type]?.category !== 'color').map(e => e.type)
  if (fx.length) f.push(`effects already on it: ${fx.join(',')}`)
  return f.length ? f.join('; ') : 'nothing measured'
}

function keyframesFor(anim: Anim, peak: number, base: number, len: number, beatsRel: number[]): { time: number; value: number; easing?: string }[] | null {
  const L = Math.max(0.1, len)
  switch (anim) {
    case 'punch': return [{ time: 0, value: peak }, { time: Math.min(L, 0.35), value: base, easing: 'easeOut' }]
    case 'fade_in': return [{ time: 0, value: base }, { time: L, value: peak, easing: 'easeInOut' }]
    case 'fade_out': return [{ time: 0, value: peak }, { time: L, value: base, easing: 'easeInOut' }]
    case 'pulse_beats': {
      const bs = beatsRel.filter(b => b >= 0 && b < L).slice(0, 16)
      if (!bs.length) return null
      const out: { time: number; value: number; easing?: string }[] = bs[0] > 0.05 ? [{ time: 0, value: base }] : []
      for (const b of bs) { out.push({ time: b, value: peak }); out.push({ time: Math.min(L, b + 0.18), value: base, easing: 'easeOut' }) }
      return out.sort((x, y) => x.time - y.time)
    }
    default: return null
  }
}

export function lookEffect(id: string, strength: S, anim: Anim, len: number, beatsRel: number[]): EffectInstance | null {
  const L = LOOKS[id]
  if (!L) return null
  const def = EFFECT_MAP[L.effect]
  const params: Record<string, number> = { ...defaultParams(L.effect) }
  for (const [k, v] of Object.entries(L.p(strength))) {
    const p = def.params.find(x => x.key === k)
    if (p) params[k] = Math.min(p.max, Math.max(p.min, v))
  }
  const e = { id: uid('fx'), type: L.effect, enabled: true, params, paramKeyframes: {} } as EffectInstance
  ;(e as EffectInstance & { matchTag?: string }).matchTag = AI_TAG
  const mp = def.params.find(x => x.key === L.main)
  if (mp && anim !== 'constant' && L.main !== 'fps') {
    const peak = params[L.main], base = Math.max(mp.min, Math.min(mp.max, mp.min === 0 ? 0 : mp.default))
    const kfs = keyframesFor(anim, peak, base, len, beatsRel)
    if (kfs) (e.paramKeyframes as Record<string, unknown>)[L.main] = kfs.map(k => ({ id: uid('kf'), time: +k.time.toFixed(3), value: +k.value.toFixed(4), easing: k.easing ?? 'linear' }))
  }
  return e
}

// ------------------------------------------------------------------ the AI request

const SYSTEM = `You are a senior anime-edit (AMV) colorist / compositor. You look at shots of a REFERENCE edit and name the visual LOOKS each shot has, from a closed list. Answer ONLY strict JSON.

The app ALREADY rebuilt, from exact measurements: the cuts, camera moves, shakes, zooms, white flashes, transitions, speed / slow-motion and the colour grade. Never describe or add those. You only name the extra looks layered on top.

How to look:
- Each shot comes as a strip of 3 frames (start / middle / end) and a 100% crop of the middle frame. Use the crop for texture: grain, halftone dots, scanlines, VHS noise are only visible there.
- Only name a look you can clearly SEE. When unsure, leave it out: a wrong look ruins the shot, a missing one is barely noticed. Most shots have 0-2 looks.
- strength: 1 = subtle (you have to look for it), 2 = clear, 3 = heavy / dominant. Be honest: subtle stays 1.
- anim: "constant" (the whole shot), "punch" (hits at the start and decays fast), "pulse_beats" (pulses on the music beats), "fade_in", "fade_out" — judge it from start vs middle vs end.
- halftone_dots = dots over a coloured image; manga_bw ONLY when the image is black & white.
- Never copy watermarks, usernames or app logos.

LOOKS (id: what it looks like):
${Object.entries(LOOKS).map(([k, v]) => `- ${k}: ${v.desc}`).join('\n')}

Answer shape:
{"shots":[{"i":<shot index>,"looks":[{"id":"<look id>","strength":1|2|3,"anim":"constant"|"punch"|"pulse_beats"|"fade_in"|"fade_out"}]}],"global":[{"id":"<look id>","strength":1|2|3}]}
"global" = looks present over the WHOLE edit (e.g. grain everywhere); do not repeat them per shot. Put global only in the first batch you are told to.`

interface ShotLooks { i: number; looks: { id: string; strength: S; anim: Anim }[] }

export function parseLooks(raw: string): { shots: ShotLooks[]; global: { id: string; strength: S }[] } {
  const i0 = raw.indexOf('{'), i1 = raw.lastIndexOf('}')
  let j: { shots?: unknown; global?: unknown } = {}
  try { j = JSON.parse(raw.slice(i0, i1 + 1)) } catch { /* empty */ }
  const st = (v: unknown): S => (v === 3 || v === '3' ? 3 : v === 2 || v === '2' ? 2 : 1)
  const an = (v: unknown): Anim => (ANIMS as readonly string[]).includes(String(v)) ? v as Anim : 'constant'
  const looks = (l: unknown) => (Array.isArray(l) ? l : []).map(x => x as Record<string, unknown>).filter(x => typeof x?.id === 'string' && LOOKS[x.id as string]).slice(0, 3).map(x => ({ id: x.id as string, strength: st(x.strength), anim: an(x.anim) }))
  return {
    shots: (Array.isArray(j.shots) ? j.shots : []).map(s => s as Record<string, unknown>).filter(s => Number.isInteger(Number(s?.i))).map(s => ({ i: Number(s.i), looks: looks(s.looks) })),
    global: looks(j.global).slice(0, 2).map(x => ({ id: x.id, strength: x.strength })),
  }
}

// ------------------------------------------------------------------ verification

const W_A = 192 // analysis width

async function statsRef(ref: AssetMeta, times: number[], w: number, h: number, cancelled: () => boolean): Promise<FrameStats[]> {
  const v = await openRef(ref)
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  const out: FrameStats[] = []
  try {
    for (const t of times) {
      if (cancelled()) throw new Error('Cancelled')
      await seek(v, t); ctx.drawImage(v, 0, 0, w, h); out.push(frameStats(ctx.getImageData(0, 0, w, h)))
    }
  } finally { v.removeAttribute('src'); v.load() }
  return out
}
async function statsDoc(doc: ProjectDoc, times: number[], w: number, h: number, cancelled: () => boolean): Promise<FrameStats[]> {
  const { renderFrames } = await import('@/lib/engine/exporter')
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  const out: FrameStats[] = []
  await renderFrames(doc, times, w, h, (_i, cv) => { ctx.drawImage(cv, 0, 0, w, h); out.push(frameStats(ctx.getImageData(0, 0, w, h))) }, cancelled)
  return out
}
/** Look distance between two frames: what looks change (sharpness, glow, fringes, contrast, brightness). */
function dist(a: FrameStats, b: FrameStats): number {
  return Math.abs(Math.log(Math.max(1e-4, a.sharp)) - Math.log(Math.max(1e-4, b.sharp))) / Math.log(1.8)
    + Math.abs(a.glow - b.glow) / 0.02 + Math.abs(a.ca - b.ca) / 0.5
    + Math.abs(a.std - b.std) / 0.035 + Math.abs(a.luma - b.luma) / 0.05 + Math.abs(a.sat - b.sat) / 0.06
}

// ------------------------------------------------------------------ main

/** The AI adds the looks of every reference shot to `doc` (clips already placed by directReplace). */
export async function claudeEdit(
  doc0: ProjectDoc, a: Omit<EditAnalysis, 'frames'>, ref: AssetMeta, onProgress: Progress,
  opts: { rounds?: number; signal?: AbortSignal; onDoc?: (d: ProjectDoc) => void } = {},
): Promise<{ doc: ProjectDoc; notes: string[] }> {
  const cancelled = () => !!opts.signal?.aborted
  const segs = a.segments
  const notes: string[] = []
  let doc: ProjectDoc = JSON.parse(JSON.stringify(doc0))
  if (segs.length && doc.composition) doc.composition.duration = +segs[segs.length - 1].end.toFixed(3)

  // looks are the AI's: drop the guesses the first pass made from thumbnails (shots and Global FX),
  // keep everything measured (colour, Motion Tile, transitions, flashes, text)
  const KEEP = new Set(['motion_tile'])
  let globalFx = doc.clips.find(c => c.kind === 'adjustment' && doc.tracks.find(t => t.id === c.trackId)?.name === 'Global FX')
  if (globalFx) globalFx.effects = (globalFx.effects ?? []).filter(e => EFFECT_MAP[e.type]?.category === 'color')
  const layers = segs.map(s => layerAt(doc, s))
  for (const l of new Set(layers)) if (l) l.effects = (l.effects ?? []).filter(e => EFFECT_MAP[e.type]?.category === 'color' || KEEP.has(e.type) || e.type === 'motion_blur')

  onProgress('Mirando cada escena del edit en grande…', 0.05)
  const views = await refViews(ref, segs, cancelled)

  // ---- ask in batches
  const plan: ShotLooks[] = []
  let global: { id: string; strength: S }[] = []
  const batches = Math.ceil(segs.length / BATCH)
  for (let b = 0; b < batches; b++) {
    if (cancelled()) throw new Error('Cancelled')
    onProgress(`La IA está leyendo los looks (${b + 1}/${batches})…`, 0.12 + 0.45 * b / batches)
    const ks = Array.from({ length: Math.min(BATCH, segs.length - b * BATCH) }, (_, j) => b * BATCH + j)
    const content: Block[] = [{ type: 'text', text: `Reference edit: ${a.duration.toFixed(2)}s, ${segs.length} shots${a.bpm ? `, ${a.bpm} BPM` : ''}. This batch: shots ${ks[0]}–${ks[ks.length - 1]}.${b === 0 ? ' Also fill "global".' : ' Leave "global" empty.'}${global.length ? ` Global looks already found: ${global.map(g => g.id).join(', ')}.` : ''}` }]
    for (const k of ks) {
      const s = segs[k]
      content.push({ type: 'text', text: `shot ${k}: ${s.start.toFixed(2)}–${s.end.toFixed(2)}s (${(s.end - s.start).toFixed(2)}s). Already built by the app: ${measuredFacts(a, k, layers[k])}. Frames start/mid/end, then 100% crop:` })
      content.push(img(views[k].strip)); content.push(img(views[k].crop))
    }
    content.push({ type: 'text', text: 'Answer the JSON now.' })
    let raw = ''
    try { raw = await askClaude({ kind: 'template', step: true, system: SYSTEM, messages: [{ role: 'user', content: content as never }], maxTokens: 4000, signal: opts.signal }) } catch (e) {
      if (cancelled()) throw e
      notes.push(`tanda ${b + 1}: la IA no respondió (${e instanceof Error ? e.message : e})`)
      continue
    }
    if (aiClient.lastServed && !aiClient.lastServed.startsWith('claude')) notes.push(`tanda ${b + 1}: respondió el modelo de respaldo (${aiClient.lastServed})`)
    const r = parseLooks(raw)
    if (b === 0) global = r.global
    for (const s of r.shots) if (ks.includes(s.i)) plan.push(s)
  }

  // ---- apply
  onProgress('Aplicando looks…', 0.6)
  const beats = a.beats ?? []
  let added = 0
  const addedBy = new Map<number, string[]>()
  for (const s of plan) {
    const layer = layers[s.i]
    if (!layer) continue
    const seg = segs[s.i], len = seg.end - seg.start
    const rel = beats.map(t => t - seg.start)
    for (const l of s.looks) {
      if (global.some(g => g.id === l.id)) continue
      const e = lookEffect(l.id, l.strength, l.anim, len, rel)
      if (!e) continue
      layer.effects = [...(layer.effects ?? []), e]; added++
      addedBy.set(s.i, [...(addedBy.get(s.i) ?? []), `${l.id}${l.strength > 1 ? ' ' + l.strength : ''}`])
    }
  }
  if (!globalFx && global.length) {
    let t = doc.tracks.find(t => t.name === 'Global FX')
    if (!t) { t = { id: uid('track'), kind: 'adjustment', name: 'Global FX', locked: false, visible: true, muted: false, height: 36 }; doc.tracks = [t, ...doc.tracks] }
    const c = { ...makeClipBase(t.id, 'Global look', 0, doc.composition.duration), kind: 'adjustment', affectCount: 0, label: defaultLabel('adjustment') } as unknown as Clip
    doc.clips.push(c); globalFx = c
  }
  if (globalFx) for (const g of global) { const e = lookEffect(g.id, g.strength, 'constant', 1, []); if (e) { globalFx.effects = [...(globalFx.effects ?? []), e]; added++ } }
  opts.onDoc?.(doc)
  notes.push(`looks: ${added} (${[...addedBy.entries()].map(([k, v]) => `escena ${k + 1}: ${v.join(', ')}`).join(' · ') || 'ninguno'}${global.length ? ` · global: ${global.map(g => g.id).join(', ')}` : ''})`)

  // ---- verify: every shot with AI looks is rendered with and without them and compared with the
  // reference; looks that make it worse are removed (strongest first, one at a time)
  const toCheck = [...addedBy.keys()]
  if (toCheck.length && !cancelled()) {
    const W = doc.composition.width, H = doc.composition.height
    const w = W_A, h = Math.max(16, Math.round(W_A * H / W / 2) * 2)
    const times = toCheck.flatMap(k => shotTimes(segs[k]).slice(0, 3))
    onProgress('Verificando cada look contra el template…', 0.7)
    const refS = await statsRef(ref, times, w, h, cancelled)
    const score = async (d: ProjectDoc) => {
      const st = await statsDoc(d, times, w, h, cancelled)
      return toCheck.map((_, q) => [0, 1, 2].reduce((acc, j) => acc + dist(st[q * 3 + j], refS[q * 3 + j]), 0) / 3)
    }
    const withLooks = await score(doc)
    const bare: ProjectDoc = JSON.parse(JSON.stringify(doc))
    for (const k of toCheck) { const l = layerAt(bare, segs[k]); if (l) l.effects = (l.effects ?? []).filter(e => !isAiLook(e)) }
    onProgress('Verificando cada look contra el template…', 0.82)
    const without = await score(bare)
    let removed = 0
    toCheck.forEach((k, q) => {
      // worse with the looks than without (beyond noise): keep only the first look, or none
      if (withLooks[q] > without[q] * 1.08 + 0.3) {
        const l = layers[k]
        if (!l) return
        const mine = (l.effects ?? []).filter(isAiLook)
        const keep = withLooks[q] < without[q] * 1.4 && mine.length > 1 ? new Set([mine[0].id]) : new Set<string>()
        l.effects = (l.effects ?? []).filter(e => !isAiLook(e) || keep.has(e.id))
        removed += mine.length - keep.size
      }
    })
    if (removed) notes.push(`verificación: ${removed} look(s) quitados porque alejaban la escena del template`)
    opts.onDoc?.(doc)
  }
  onProgress('Listo', 1)
  return { doc, notes }
}
