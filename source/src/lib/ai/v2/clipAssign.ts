/**
 * ANIME STUDIO — Plantilla IA v2 · which clip goes in which scene (by CONTENT)
 *
 * The old assignment was the upload order. Here the AI sees one frame of every scene of the
 * template (with the kind of clip the template designer said fits it: "close-up face, calm",
 * "fast action"…) and three frames of every clip the user uploaded, and pairs them up: a calm
 * close-up scene gets the user's calm close-up, an attack gets the action clip.
 * Any failure (no answer, bad JSON, too many images) falls back to the upload order.
 */
import type { AssetMeta } from '@/lib/engine/types'
import type { EditAnalysis, TemplateSpec } from '../editTemplate'
import { askClaude } from '../aiClient'

type Img = { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg'; data: string } }
type Block = Img | { type: 'text'; text: string }
const MAX_IMAGES = 44

async function clipStrip(a: AssetMeta, url: string): Promise<string | null> {
  const FW = 200
  try {
    if (a.kind === 'image') {
      const im = new Image(); im.crossOrigin = 'anonymous'; im.src = url
      await im.decode()
      const c = document.createElement('canvas'); c.width = FW; c.height = Math.round(FW * im.naturalHeight / Math.max(1, im.naturalWidth))
      c.getContext('2d')!.drawImage(im, 0, 0, c.width, c.height)
      return c.toDataURL('image/jpeg', 0.75).split(',')[1]
    }
    const v = document.createElement('video')
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.src = url
    await new Promise<void>((res, rej) => { v.onloadeddata = () => res(); v.onerror = () => rej(new Error('open')); setTimeout(() => rej(new Error('timeout')), 15000) })
    const fh = Math.round(FW * (v.videoHeight || 9) / Math.max(1, v.videoWidth || 16))
    const c = document.createElement('canvas'); c.width = FW * 3; c.height = fh
    const x = c.getContext('2d')!
    const d = v.duration || 1
    for (let i = 0; i < 3; i++) {
      await new Promise<void>(res => {
        let done = false
        const fin = () => { if (done) return; done = true; clearTimeout(cap); v.removeEventListener('seeked', fin); res() }
        const cap = setTimeout(fin, 2500)
        v.addEventListener('seeked', fin)
        v.currentTime = Math.min(d - 0.05, d * (0.2 + 0.3 * i))
      })
      x.drawImage(v, i * FW, 0, FW, fh)
    }
    v.removeAttribute('src'); v.load()
    return c.toDataURL('image/jpeg', 0.75).split(',')[1]
  } catch { return null }
}

/**
 * Returns, for every scene group, the index of the clip to use (into `clips`), or null when the
 * AI could not decide (the caller keeps the upload order).
 */
export async function assignClipsByContent(
  a: Pick<EditAnalysis, 'segments' | 'frames'>, spec: TemplateSpec, groups: number[], clips: AssetMeta[],
  srcOf: (a: AssetMeta) => string, signal?: AbortSignal,
): Promise<{ map: number[]; why: string } | null> {
  const nG = Math.max(0, ...groups) + 1
  if (clips.length < 2 || nG < 2 || nG + clips.length > MAX_IMAGES) return null
  // one representative scene per group: its first shot
  const first: number[] = []
  groups.forEach((g, k) => { if (first[g] === undefined) first[g] = k })
  const content: Block[] = [{ type: 'text', text: `A reference edit has ${nG} distinct scenes; the user uploaded ${clips.length} clips. Pair each scene with the user's clip whose CONTENT fits it best (type of shot, close-up vs wide, calm vs action, mood, light). Scenes first, then clips.` }]
  for (let g = 0; g < nG; g++) {
    const k = first[g]
    const f = a.frames?.find(x => x.seg === k && x.pos === 'mid') ?? a.frames?.find(x => x.seg === k)
    const s = spec.segments[k], seg = a.segments[k]
    const reps = groups.filter(x => x === g).length
    content.push({ type: 'text', text: `SCENE ${g}: ${seg ? (seg.end - seg.start).toFixed(2) + 's' : ''}${reps > 1 ? `, appears ${reps} times` : ''}, role ${s?.role ?? 'shot'}, fits: ${s?.slotHint ?? 'any clip'}, motion ${seg?.motion?.toFixed?.(2) ?? '?'}` })
    if (f) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.jpeg } })
  }
  let shown = 0
  for (let c = 0; c < clips.length; c++) {
    const strip = await clipStrip(clips[c], srcOf(clips[c]))
    content.push({ type: 'text', text: `CLIP ${c}: "${clips[c].name.slice(0, 40)}"${clips[c].kind === 'video' ? `, ${(clips[c].duration || 0).toFixed(1)}s` : ', still image'}` })
    if (strip) { content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: strip } }); shown++ }
  }
  if (shown < 2) return null
  content.push({ type: 'text', text: `Rules: every scene gets exactly one clip. ${clips.length >= nG ? 'Use each clip at most once.' : 'Use every clip at least once before repeating one.'} Answer ONLY JSON: {"assign":[{"scene":0,"clip":2}, ...],"why":"one short sentence in Spanish"}` })
  let raw = ''
  try {
    raw = await askClaude({ kind: 'template', step: true, system: 'You are an anime-edit (AMV) editor choosing footage for each scene. Answer only strict JSON.', messages: [{ role: 'user', content: content as never }], maxTokens: 1500, signal })
  } catch { return null }
  let j: { assign?: { scene?: unknown; clip?: unknown }[]; why?: unknown } = {}
  try { j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) } catch { return null }
  const map: number[] = new Array(nG).fill(-1)
  for (const x of j.assign ?? []) {
    const g = Number(x.scene), c = Number(x.clip)
    if (Number.isInteger(g) && Number.isInteger(c) && g >= 0 && g < nG && c >= 0 && c < clips.length && map[g] < 0) map[g] = c
  }
  // fill gaps with unused clips first, then round-robin; enforce "at most once" when possible
  const used = new Set<number>()
  for (let g = 0; g < nG; g++) {
    if (map[g] >= 0 && clips.length >= nG && used.has(map[g])) map[g] = -1
    if (map[g] >= 0) used.add(map[g])
  }
  for (let g = 0; g < nG; g++) {
    if (map[g] >= 0) continue
    let c = clips.findIndex((_, i) => !used.has(i))
    if (c < 0) c = g % clips.length
    map[g] = c; used.add(c)
  }
  return { map, why: typeof j.why === 'string' ? j.why.slice(0, 200) : '' }
}
