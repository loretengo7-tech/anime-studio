/**
 * Plantilla IA · "Claude editor"
 *
 * Claude watches the reference edit almost frame by frame (one contact sheet per shot, up to
 * 8 frames/s) and edits the project itself with the assistant's operations (effects from the
 * FULL catalog, keyframes, camera moves, speed/Twixtor, transitions, text). Then it watches its
 * own render next to the reference, shot by shot, and corrects itself.
 *
 * The cuts/clip windows come from directReplace; everything on top of them is Claude's.
 */
import type { AssetMeta, Clip, ProjectDoc } from '@/lib/engine/types'
import { validateOperations, executeOperations } from '@/lib/engine/aiTools'
import { buildSystemPrompt, parseAIResponse } from './prompt'
import { askClaude } from './aiClient'
import { EFFECT_MAP } from '@/lib/engine/effects'
import type { EditAnalysis } from './editTemplate'

type Progress = (phase: string, progress: number) => void
type Img = { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg'; data: string } }

const CELL = 176, COLS = 4, FPS = 8, MAXF = 8

function shotTimes(s: { start: number; end: number }): number[] {
  const len = Math.max(0.04, s.end - s.start)
  const n = Math.max(2, Math.min(MAXF, Math.round(len * FPS)))
  return Array.from({ length: n }, (_, i) => +(s.start + len * (i + 0.5) / n).toFixed(3))
}

function sheet(frames: CanvasImageSource[], aspect: number): string {
  const ch = Math.round(CELL / aspect), cols = Math.min(COLS, frames.length), rows = Math.ceil(frames.length / cols)
  const c = document.createElement('canvas'); c.width = cols * CELL; c.height = rows * ch
  const x = c.getContext('2d')!
  x.fillStyle = '#000'; x.fillRect(0, 0, c.width, c.height)
  frames.forEach((f, i) => x.drawImage(f, (i % cols) * CELL, Math.floor(i / cols) * ch, CELL, ch))
  return c.toDataURL('image/jpeg', 0.7).split(',')[1]
}

const img = (data: string): Img => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } })

async function refSheets(ref: AssetMeta, shots: number[][], aspect: number, cancelled: () => boolean): Promise<string[]> {
  const { mediaManager } = await import('@/lib/media/mediaManager')
  const v = document.createElement('video')
  v.muted = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'
  v.src = mediaManager.urlOf(ref.id) || ref.proxyUrl || ref.url || ''
  await new Promise<void>((res, rej) => { v.onloadeddata = () => res(); v.onerror = () => rej(new Error('No se pudo abrir el template')); v.load() })
  const ch = Math.round(CELL / aspect)
  const out: string[] = []
  try {
    for (const ts of shots) {
      const fr: HTMLCanvasElement[] = []
      for (const t of ts) {
        if (cancelled()) throw new Error('Cancelled')
        await new Promise<void>(res => {
          let done = false
          const fin = () => { if (done) return; done = true; clearTimeout(cap); v.removeEventListener('seeked', fin); res() }
          const cap = setTimeout(fin, 3000)
          v.addEventListener('seeked', fin)
          v.currentTime = Math.min(Math.max(0, (v.duration || 1e9) - 0.01), t)
        })
        const c = document.createElement('canvas'); c.width = CELL; c.height = ch
        c.getContext('2d')!.drawImage(v, 0, 0, CELL, ch); fr.push(c)
      }
      out.push(sheet(fr, aspect))
    }
  } finally { v.removeAttribute('src'); v.load() }
  return out
}

async function ourSheets(doc: ProjectDoc, shots: number[][], aspect: number, cancelled: () => boolean): Promise<string[]> {
  const { renderFrames } = await import('@/lib/engine/exporter')
  const ch = Math.round(CELL / aspect)
  const all = shots.flat(), fr: HTMLCanvasElement[] = []
  await renderFrames(doc, all, CELL, ch, (_i, cv) => {
    const c = document.createElement('canvas'); c.width = CELL; c.height = ch
    c.getContext('2d')!.drawImage(cv, 0, 0, CELL, ch); fr.push(c)
  }, cancelled)
  let k = 0
  return shots.map(ts => { const s = sheet(fr.slice(k, k + ts.length), aspect); k += ts.length; return s })
}

function layerAt(doc: ProjectDoc, s: { start: number; end: number }): Clip | null {
  const mid = (s.start + s.end) / 2
  const c = doc.clips.filter(c => (c.kind === 'precomp' || c.kind === 'video' || c.kind === 'image') && !c.templateSlot && c.start <= mid && c.start + c.duration > mid)
  c.sort((a, b) => Math.abs(a.start - s.start) - Math.abs(b.start - s.start))
  return c[0] ?? null
}

const RULES = `
YOU ARE REPLICATING A REFERENCE EDIT (template mode). The user's clips are already cut and placed on the beat, one per shot, with the reference's speed/Twixtor. Your job: everything else, so each shot LOOKS AND MOVES like the reference.
- Each reference shot comes as a contact sheet (frames left→right, top→bottom, evenly spread over the shot, about ${FPS} per second). Read them like an editor: camera moves (zoom, pan, rotation, shake: amount and timing), flashes/white frames, glow/bloom, RGB split / chromatic aberration, halftone, blur, glitch, film grain, vignette, light leaks, overlays, speed feel, transitions between shots, brightness/contrast changes over time.
- Use the FULL effect catalog (halftone, rgb_split, glow, shake, etc.). Animate with add_keyframes (times relative to clip start) when the reference changes over the shot. Match strength honestly: subtle stays subtle.
- Each clip already carries a colour match of its reference shot (colour-category effects): keep them, do not add more grading.
- Halftone: a dot screen over a still-coloured image = pro_halftone (S_Halftone) with low mix/opacity; 'Manga Halftone' (halftone) ONLY when the shot becomes a black & white manga page. Same care for every look: pick the effect whose description matches what you SEE, and its strength.
- Do not move/trim/split/delete the placed clips and do not touch speed/time remap unless a shot clearly needs it.
- Never add text that is a watermark, handle or app logo (TikTok, @names, CapCut…).
- Only use the clipIds given. Up to 200 operations.`

function sceneList(doc: ProjectDoc, segs: EditAnalysis['segments']): string {
  return segs.map((s, k) => {
    const l = layerAt(doc, s)
    return `shot ${k}: ${s.start.toFixed(2)}–${s.end.toFixed(2)}s (${(s.end - s.start).toFixed(2)}s) clipId=${l?.id ?? 'none'}${l?.effects?.length ? ` effects=[${l.effects.map(e => e.type).join(',')}]` : ''}`
  }).join('\n')
}

async function applyLive(doc: ProjectDoc, ops: ReturnType<typeof validateOperations>['valid'], onDoc?: (d: ProjectDoc) => void): Promise<ProjectDoc> {
  if (!onDoc) return executeOperations(doc, ops).doc
  for (let i = 0; i < ops.length; i += 4) {
    doc = executeOperations(doc, ops.slice(i, i + 4)).doc
    onDoc(doc)
    await new Promise(r => setTimeout(r, 120))
  }
  return doc
}

async function ask(content: (Img | { type: 'text'; text: string })[], signal?: AbortSignal) {
  const raw = await askClaude({ kind: 'template', system: buildSystemPrompt() + RULES, messages: [{ role: 'user', content: content as never }], maxTokens: 24000, signal })
  const { reply, operations } = parseAIResponse(raw)
  const v0 = validateOperations(operations)
  // never copy watermarks / handles / app logos
  const bad = /tiktok|capcut|instagram|@|\.com|_oficial|official/i
  const valid = v0.valid.filter(o => !(o.op === 'add_text' && bad.test(JSON.stringify(o))))
  const errors = v0.errors
  return { reply, valid, errors }
}

/** Gemini watches the WHOLE reference video (motion, timing, transitions) and writes a per-shot breakdown. */
async function watchVideo(ref: AssetMeta, segs: EditAnalysis['segments'], signal?: AbortSignal): Promise<string> {
  try {
    const { mediaManager } = await import('@/lib/media/mediaManager')
    const url = mediaManager.urlOf(ref.id) || ref.proxyUrl || ref.url
    if (!url) return ''
    const blob = await (await fetch(url)).blob()
    if (blob.size > 14e6) return ''
    const b64 = await new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] ?? ''); r.onerror = rej; r.readAsDataURL(blob) })
    const shots = segs.map((s, k) => `shot ${k}: ${s.start.toFixed(2)}-${s.end.toFixed(2)}s`).join('\n')
    return await askClaude({
      kind: 'template', provider: 'gemini', maxTokens: 6000, signal,
      system: 'You are a senior anime-edit (AMV) analyst. Describe precisely, no fluff.',
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: (blob.type || 'video/mp4') as never, data: b64 } },
        { type: 'text', text: `Watch this edit with its motion and audio. For EACH shot below, list in one line: camera (zoom in/out %, pan, rotation, shake strength and exact moments), flashes/white frames, transition into the next shot, speed feel (slow-mo, ramp), and every visual effect with its strength (glow, RGB split, halftone dots, blur, grain, glitch, overlays, light leaks…). Ignore watermarks/logos.\n${shots}` },
      ] as never }],
    })
  } catch { return '' }
}

/** Claude edits `doc` (clips already placed) to replicate the reference. */
export async function claudeEdit(
  doc0: ProjectDoc, a: Omit<EditAnalysis, 'frames'>, ref: AssetMeta, onProgress: Progress,
  opts: { rounds?: number; signal?: AbortSignal; onDoc?: (d: ProjectDoc) => void } = {},
): Promise<{ doc: ProjectDoc; notes: string[] }> {
  const cancelled = () => !!opts.signal?.aborted
  const segs = a.segments
  const aspect = (doc0.composition?.width || 1080) / (doc0.composition?.height || 1920)
  const shots = segs.map(shotTimes)
  const notes: string[] = []
  let doc = doc0
  // a clean base: Claude decides every effect
  for (const c of doc.clips) if (c.kind === 'video' || c.kind === 'precomp' || c.kind === 'image') c.effects = (c.effects ?? []).filter(e => EFFECT_MAP[e.type]?.category === 'color')
  // the edit ends with its last real shot (end cards are trimmed)
  if (segs.length && doc.composition) doc.composition.duration = +segs[segs.length - 1].end.toFixed(3)

  onProgress('Analizando el edit cuadro por cuadro…', 0.05)
  const refs = await refSheets(ref, shots, aspect, cancelled)

  onProgress('Mirando el edit completo…', 0.15)
  const watched = await watchVideo(ref, segs, opts.signal)
  // ---- pass 1: build
  onProgress('Armando el edit…', 0.2)
  const c1: (Img | { type: 'text'; text: string })[] = [{ type: 'text', text: `Reference edit: ${a.duration.toFixed(2)}s, ${segs.length} shots, beats at ${(a.beats ?? []).slice(0, 80).map(b => b.toFixed(2)).join(',')}.\nShots and the user's clip placed on each:\n${sceneList(doc, segs)}\nContact sheets of each REFERENCE shot follow, in order.${watched ? `\nA video analyst WATCHED the whole edit in motion; trust it for motion, timing and transitions:\n${watched.slice(0, 8000)}` : ''}` }]
  refs.forEach((r, k) => { c1.push({ type: 'text', text: `shot ${k}` }); c1.push(img(r)) })
  c1.push({ type: 'text', text: 'Emit the operations that replicate every shot.' })
  let r1 = await ask(c1, opts.signal)
  doc = await applyLive(doc, r1.valid, opts.onDoc)
  notes.push(`armado: ${r1.valid.length} operaciones${r1.errors.length ? `, ${r1.errors.length} rechazadas` : ''}`)

  // ---- correction passes: Claude sees its render next to the reference
  const rounds = opts.rounds ?? 2
  for (let it = 0; it < rounds; it++) {
    if (cancelled()) throw new Error('Cancelled')
    onProgress(`Revisando y corrigiendo (${it + 1}/${rounds})…`, 0.45 + 0.5 * it / rounds)
    const ours = await ourSheets(doc, shots, aspect, cancelled)
    const c: (Img | { type: 'text'; text: string })[] = [{ type: 'text', text: `Correction round ${it + 1}. Current project per shot:\n${sceneList(doc, segs)}\nFor each shot: REFERENCE sheet, then YOUR RENDER sheet. Compare camera motion, shake, flashes, effects (missing/extra/too strong/too weak) and fix ONLY what differs (remove_effect / clear_property_keyframes then re-add if needed). If everything matches, return no operations.` }]
    shots.forEach((_, k) => { c.push({ type: 'text', text: `shot ${k} — reference / yours` }); c.push(img(refs[k])); c.push(img(ours[k])) })
    r1 = await ask(c, opts.signal)
    if (!r1.valid.length) { notes.push(`ronda ${it + 1}: sin cambios`); break }
    doc = await applyLive(doc, r1.valid, opts.onDoc)
    notes.push(`ronda ${it + 1}: ${r1.valid.length} correcciones`)
  }
  onProgress('Listo', 1)
  return { doc, notes }
}
