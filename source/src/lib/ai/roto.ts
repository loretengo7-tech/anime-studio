'use client'
/**
 * Text-prompted roto: "hacele roto al chico de pelo negro" →
 *  1. grab a few frames of the clip
 *  2. the vision AI marks points on the requested object in each frame
 *  3. the segmenter bakes the matte, re-anchored on every AI keyframe
 * Then either cut it out (sx_cutout) or recolour it (sx_char_recolor).
 */
import { askClaude } from './aiClient'
import { bakeCutout } from '@/lib/engine/cutout'
import { mediaManager } from '@/lib/media/mediaManager'
import { useEditorStore } from '@/lib/store/editorStore'
import { EFFECT_MAP } from '@/lib/engine/effects'
import { playbackEngine } from '@/lib/engine/playback'
import { uid } from '@/lib/engine/types'
import type { Clip, VideoClip, ImageClip } from '@/lib/engine/types'

type Pt = { x: number; y: number }

async function grabFrames(clip: Clip, times: number[]): Promise<{ t: number; b64: string }[]> {
  const doc = useEditorStore.getState().doc
  const draw = (src: CanvasImageSource, sw: number, sh: number) => {
    const k = Math.min(1, 768 / Math.max(sw, sh))
    const cv = document.createElement('canvas'); cv.width = Math.round(sw * k); cv.height = Math.round(sh * k)
    cv.getContext('2d')!.drawImage(src, 0, 0, cv.width, cv.height)
    return cv.toDataURL('image/jpeg', 0.82).split(',')[1]
  }
  if (clip.kind === 'image') {
    const src = mediaManager.get(clip as ImageClip, 0) as HTMLCanvasElement | null
    if (!src) throw new Error('Image not loaded yet')
    return [{ t: 0, b64: draw(src, src.width, src.height) }]
  }
  const vc = clip as VideoClip
  const asset = doc.assets.find(a => a.id === vc.assetId)
  if (!asset) throw new Error('Footage missing')
  const el = document.createElement('video')
  el.muted = true; el.playsInline = true; el.preload = 'auto'; el.crossOrigin = 'anonymous'; el.src = asset.url
  await new Promise<void>((res, rej) => { el.onloadeddata = () => res(); el.onerror = () => rej(new Error('Video could not be decoded')); setTimeout(res, 8000) })
  const out: { t: number; b64: string }[] = []
  for (const t of times) {
    await mediaManager.seek(el, t, { exact: true })
    out.push({ t, b64: draw(el, el.videoWidth, el.videoHeight) })
  }
  el.removeAttribute('src'); el.load()
  return out
}

type Anchor = { t: number; pts: Pt[]; neg: Pt[]; box: [number, number, number, number] | null }
async function locate(frames: { t: number; b64: string }[], target: string): Promise<Anchor[]> {
  const content: unknown[] = [{ type: 'text', text: `Target to rotoscope: "${target}". For EACH of the ${frames.length} frames (in order) give (normalized 0..1, x right, y down):
- "box": tight bounding box [x1,y1,x2,y2] around the WHOLE target (include hair, weapon, cape that belong to it),
- "pos": 1-5 points ON the target: first on its biggest solid part, then on separate parts that must be included (hair tips, weapon, hand),
- "neg": 0-4 points on things right next to it that must NOT be included (other characters, background objects touching it).
If the target is not visible in a frame use {"box":null,"pos":[],"neg":[]}. Answer ONLY JSON: {"frames":[{"box":[0.3,0.1,0.7,0.95],"pos":[{"x":0.5,"y":0.5}],"neg":[]}, ...]}` }]
  frames.forEach((f, i) => { content.push({ type: 'text', text: `Frame ${i + 1}` }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.b64 } }) })
  const raw = await askClaude({ kind: 'chat', system: 'You are a precise visual locator for a video rotoscoping tool. Output strict JSON only.', messages: [{ role: 'user', content: content as never }], maxTokens: 2000 })
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) throw new Error('The AI could not locate the target')
  const parsed = JSON.parse(m[0]) as { frames: { box?: number[] | null; pos?: Pt[]; neg?: Pt[] }[] }
  const cl = (v: number) => Math.min(0.99, Math.max(0.01, v))
  const ptsOf = (a?: Pt[]) => (a ?? []).filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.y)).map(p => ({ x: cl(p.x), y: cl(p.y) }))
  return frames.map((f, i) => {
    const fr = parsed.frames?.[i] ?? {}
    const b = Array.isArray(fr.box) && fr.box.length === 4 && fr.box.every(Number.isFinite) ? fr.box.map(cl) as [number, number, number, number] : null
    return { t: f.t, pts: ptsOf(fr.pos), neg: ptsOf(fr.neg), box: b && b[2] > b[0] && b[3] > b[1] ? b : null }
  })
}

export type RotoAction = { clipId: string; target: string; mode?: 'cutout' | 'recolor' | 'matte'; recolor?: Record<string, number> }

export async function runRotoObject(a: RotoAction, onProgress: (msg: string) => void): Promise<string> {
  const s = useEditorStore.getState()
  let clip = s.doc.clips.find(c => c.id === a.clipId)
  if (!clip) throw new Error('Layer not found')
  // pre-comp layer (e.g. "Precomp N" → "Precomp N (Twixtor)" → clip): cut the footage inside it
  for (let i = 0; i < 5 && clip && clip.kind === 'precomp'; i++) {
    const pc = s.doc.precomps?.find(p => p.id === (clip as { precompId: string }).precompId)
    clip = pc?.clips.find(c => c.kind === 'video' || c.kind === 'precomp' || c.kind === 'image')
  }
  if (!clip || (clip.kind !== 'video' && clip.kind !== 'image')) throw new Error('Esta precomp no tiene un clip de video adentro')
  const targetId = clip.id
  const vc = clip as VideoClip
  const src0 = clip.kind === 'video' ? vc.inPoint : 0
  const span = clip.kind === 'video' ? clip.duration * Math.max(0.05, vc.speed || 1) : 0
  // one AI keyframe every ~0.75 s (max 10) so the tracking is re-anchored often
  const k = clip.kind === 'video' ? Math.min(10, Math.max(2, Math.ceil(span / 0.75))) : 1
  const times = Array.from({ length: k }, (_, i) => src0 + (k === 1 ? 0 : (span - 0.04) * i / (k - 1)))
  const mode = a.mode ?? 'cutout'
  // generic subject ("the character", "remove the background") → pure AI matte on every frame
  const generic = !a.target || /^(the )?(main )?(character|person|subject|personaje|persona|chica|chico|fondo|background)s?$/i.test(a.target.trim())
  let n: number, nAnchors = 0
  if (generic && mode !== 'recolor') {
    n = await bakeCutout(s.doc, clip, { x: 0.5, y: 0.5 }, src0, p => onProgress(`IA analizando cuadro por cuadro… ${Math.round(p * 100)}%`), () => false, { aiOnly: true, maxD: 1024, onStatus: onProgress })
  } else {
  onProgress('Mirando el clip…')
  const frames = await grabFrames(clip, times)
  onProgress(`Ubicando "${a.target}"…`)
  const anchors = (await locate(frames, a.target)).filter(x => x.pts.length)
  if (!anchors.length) throw new Error(`No encontré "${a.target}" en este clip`)
  const first = anchors[0]
  nAnchors = anchors.length
  n = await bakeCutout(s.doc, clip, first.pts[0], first.t, p => onProgress(`IA analizando cuadro por cuadro… ${Math.round(p * 100)}%`), () => false, { anchors, maxD: 1024, onStatus: onProgress })
  }
  if (mode !== 'matte') {
    useEditorStore.getState().mutate(d => {
      const c = d.clips.find(x => x.id === targetId) ?? (d.precomps ?? []).flatMap(p => p.clips).find(x => x.id === targetId)
      if (!c) return
      const type = mode === 'recolor' ? 'sx_char_recolor' : 'sx_ai_matte'
      if (type === 'sx_ai_matte') c.effects = c.effects.filter(e => e.type !== 'sx_cutout')
      const def = EFFECT_MAP[type]
      let fx = c.effects.find(e => e.type === type)
      if (!fx) { fx = { id: uid('fx'), type, enabled: true, params: Object.fromEntries(def.params.map(p => [p.key, p.default])), paramKeyframes: {} }; if (type === 'sx_ai_matte') c.effects.unshift(fx); else c.effects.push(fx) }
      if (mode === 'recolor' && a.recolor) for (const [kk, v] of Object.entries(a.recolor)) if (Number.isFinite(v)) fx.params[kk] = v
    })
  }
  playbackEngine.clearCache()
  return `Fondo quitado con IA: ${n} cuadros analizados uno por uno${nAnchors ? ` (${nAnchors} puntos de control para "${a.target}")` : ''}.`
}
