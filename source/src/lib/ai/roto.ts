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

async function locate(frames: { t: number; b64: string }[], target: string): Promise<{ t: number; pts: Pt[] }[]> {
  const content: unknown[] = [{ type: 'text', text: `Target to rotoscope: "${target}". For EACH of the ${frames.length} frames (in order) return 1-5 points ON the target (normalized 0..1, x right, y down): first point on the biggest solid part of it (torso/centre), then points on separate parts that must be included (hair, weapon, arm, cape). Never put a point on the background or on another object/person. If the target is not visible in a frame return an empty list for it. Answer ONLY JSON: {"frames":[[{"x":0.5,"y":0.4}],...]}` }]
  frames.forEach((f, i) => { content.push({ type: 'text', text: `Frame ${i + 1}` }); content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.b64 } }) })
  const raw = await askClaude({ kind: 'chat', system: 'You are a precise visual locator for a video rotoscoping tool. Output strict JSON only.', messages: [{ role: 'user', content: content as never }], maxTokens: 2000 })
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) throw new Error('The AI could not locate the target')
  const parsed = JSON.parse(m[0]) as { frames: Pt[][] }
  return frames.map((f, i) => ({ t: f.t, pts: (parsed.frames?.[i] ?? []).filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.y)).map(p => ({ x: Math.min(0.99, Math.max(0.01, p.x)), y: Math.min(0.99, Math.max(0.01, p.y)) })) }))
}

export type RotoAction = { clipId: string; target: string; mode?: 'cutout' | 'recolor' | 'matte'; recolor?: Record<string, number> }

export async function runRotoObject(a: RotoAction, onProgress: (msg: string) => void): Promise<string> {
  const s = useEditorStore.getState()
  const clip = s.doc.clips.find(c => c.id === a.clipId)
  if (!clip) throw new Error('Layer not found')
  const vc = clip as VideoClip
  const src0 = clip.kind === 'video' ? vc.inPoint : 0
  const span = clip.kind === 'video' ? clip.duration * Math.max(0.05, vc.speed || 1) : 0
  // one AI keyframe every ~0.75 s (max 10) so the tracking is re-anchored often
  const k = clip.kind === 'video' ? Math.min(10, Math.max(2, Math.ceil(span / 0.75))) : 1
  const times = Array.from({ length: k }, (_, i) => src0 + (k === 1 ? 0 : (span - 0.04) * i / (k - 1)))
  onProgress('Mirando el clip…')
  const frames = await grabFrames(clip, times)
  onProgress(`Ubicando "${a.target}"…`)
  const anchors = (await locate(frames, a.target)).filter(x => x.pts.length)
  if (!anchors.length) throw new Error(`No encontré "${a.target}" en este clip`)
  const first = anchors[0]
  const n = await bakeCutout(s.doc, clip, first.pts[0], first.t, p => onProgress(`Recortando… ${Math.round(p * 100)}%`), () => false, { anchors, maxD: 640 })
  const mode = a.mode ?? 'cutout'
  if (mode !== 'matte') {
    useEditorStore.getState().mutate(d => {
      const c = d.clips.find(x => x.id === a.clipId)
      if (!c) return
      const type = mode === 'recolor' ? 'sx_char_recolor' : 'sx_cutout'
      const def = EFFECT_MAP[type]
      let fx = c.effects.find(e => e.type === type)
      if (!fx) { fx = { id: uid('fx'), type, enabled: true, params: Object.fromEntries(def.params.map(p => [p.key, p.default])), paramKeyframes: {} }; if (type === 'sx_cutout') c.effects.unshift(fx); else c.effects.push(fx) }
      if (mode === 'recolor' && a.recolor) for (const [kk, v] of Object.entries(a.recolor)) if (Number.isFinite(v)) fx.params[kk] = v
    })
  }
  playbackEngine.clearCache()
  return `Roto de "${a.target}" listo (${n} cuadros, ${anchors.length} puntos de control IA).`
}
