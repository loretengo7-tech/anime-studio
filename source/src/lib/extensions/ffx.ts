/**
 * ANIME STUDIO — After Effects animation presets (.ffx)
 *
 * A .ffx is a RIFX file like a .aep. We read the effect match names it holds
 * ("ADBE Gaussian Blur 2", "ADBE Glo2", "CC Light Rays"…) and add the matching
 * AnimeStudio effects to the selected layers with default values. Effect
 * settings and keyframes stored in the preset are AE-internal and not converted.
 */
import { useEditorStore } from '@/lib/store/editorStore'
import { EFFECT_MAP } from '@/lib/engine/effects'
import { uid, type Clip, type EffectInstance, type KeyframeTrack } from '@/lib/engine/types'
import { playbackEngine } from '@/lib/engine/playback'
import { MATCH_TO_TYPE } from './matchNames'
import { __aep } from '@/lib/media/aepImport'
import { BORIS_PACK } from '@/lib/engine/borisPack'
/** AE match name → our effect type (built-in table, then the Sapphire/BCC pack by name: "S_Sharpen", "BCC Glow"…) */
function typeFor(match: string): string | undefined {
  if (MATCH_TO_TYPE[match]) return MATCH_TO_TYPE[match]
  const m = match.replace(/^S_/, 'S_').toLowerCase()
  const hit = BORIS_PACK.find(e => e.name.toLowerCase() === m || e.name.toLowerCase().replace(/\s+/g, '') === m.replace(/\s+/g, ''))
  return hit?.fx[0]?.type
}

const SKIP = /^ADBE (Effect Parade|Effect Mask Parade|Force CPU|Transform Group|Effect Built In Params|Group End|Root Vectors Group|Text Properties|Marker|Time Remapping|Mask Parade|Layer Styles|Material Options Group|Audio Group|Extrusion|Plane Options Group|Vector)/

export function ffxEffectNames(buf: Uint8Array): string[] {
  const dec = new TextDecoder('latin1')
  if (dec.decode(buf.subarray(0, 4)) !== 'RIFX') throw new Error('Not an After Effects preset (RIFX header missing)')
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const names: string[] = []
  // tdmn chunks: 'tdmn' + u32 size + NUL-padded match name; find them by scanning
  for (let o = 12; o + 8 <= buf.length; o++) {
    if (buf[o] !== 0x74 || buf[o + 1] !== 0x64 || buf[o + 2] !== 0x6d || buf[o + 3] !== 0x6e) continue
    const size = dv.getUint32(o + 4)
    if (size < 2 || size > 64 || o + 8 + size > buf.length) continue
    const n = dec.decode(buf.subarray(o + 8, o + 8 + size)).replace(/\0[\s\S]*$/, '').trim()
    if (n && !SKIP.test(n) && !/^ADBE (Position|Scale|Rotate|Opacity|Anchor)/.test(n)) names.push(n)
    o += 7 + size
  }
  return names
}

// ------------------------------------------------------------------ full reader (values, ranges, keyframes)
type Chunk = { id: string; list?: string; data?: Uint8Array; text?: string; children?: Chunk[] }
export interface FfxParam { match: string; name: string; value: number; min?: number; max?: number; keys?: { time: number; value: number }[] }
export interface FfxEffect { match: string; name: string; params: FfxParam[] }

const latin = new TextDecoder('latin1'), utf8 = new TextDecoder('utf-8')
const cstr = (d?: Uint8Array) => (d ? latin.decode(d).replace(/\0[\s\S]*$/, '').trim() : '')
/** tdsn = "Utf8" + u32 length + text */
function tdsnText(d?: Uint8Array): string {
  if (!d || d.length < 8) return ''
  const n = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(4)
  return utf8.decode(d.subarray(8, 8 + n)).replace(/\0/g, '').trim()
}
const f64 = (d?: Uint8Array, o = 0) => (d && d.length >= o + 8 ? new DataView(d.buffer, d.byteOffset, d.byteLength).getFloat64(o) : undefined)

/** best-effort keyframes: LIST 'list' → lhd3 (count, item size) + ldat items (time ticks + value) */
function readKeys(tdbs: Chunk, fps: number): { time: number; value: number }[] | undefined {
  const lst = tdbs.children?.find(c => c.list === 'list')
  const hd = lst?.children?.find(c => c.id === 'lhd3')?.data, ld = lst?.children?.find(c => c.id === 'ldat')?.data
  if (!hd || !ld || hd.length < 20) return undefined
  const dv = new DataView(hd.buffer, hd.byteOffset, hd.byteLength)
  const count = dv.getUint16(10), size = dv.getUint16(18) || dv.getUint16(16)
  if (!count || !size || count * size > ld.length) return undefined
  const lv = new DataView(ld.buffer, ld.byteOffset, ld.byteLength)
  const out: { time: number; value: number }[] = []
  for (let i = 0; i < count; i++) {
    const o = i * size
    const ticks = lv.getInt32(o + 1) // frames × time-scale units
    const v = size >= 16 ? lv.getFloat64(o + 8) : 0
    if (!Number.isFinite(v)) return undefined
    out.push({ time: ticks / Math.max(1, fps) / 1000 > 1e4 ? ticks / 1e6 : ticks / Math.max(1, fps), value: v })
  }
  // sanity: times must grow
  for (let i = 1; i < out.length; i++) if (out[i].time < out[i - 1].time) return undefined
  return out
}

export function ffxReadEffects(buf: Uint8Array, fps = 30): FfxEffect[] {
  const root = __aep.parseRifx(buf) as Chunk
  const effects: FfxEffect[] = []
  // each effect = LIST sspc { fnam (display name), parT (definitions), tdgp (values: tdmn "<match>-NNNN" + tdbs) }
  const walk = (c: Chunk) => {
    for (const k of c.children ?? []) {
      if (k.list === 'sspc') {
        const grp = k.children?.find(x => x.list === 'tdgp')
        const g = grp?.children ?? []
        const first = g.find(x => x.id === 'tdmn')
        const match = cstr(first?.data).replace(/-\d{4}$/, '')
        if (!match || SKIP.test(match)) continue
        const name = tdsnText(k.children?.find(x => x.id === 'fnam')?.data) || match
        const params: FfxParam[] = []
        for (let j = 0; j < g.length; j++) {
          if (g[j].id !== 'tdmn' || g[j + 1]?.list !== 'tdbs') continue
          const pm = cstr(g[j].data), tb = g[j + 1]
          if (!pm.startsWith(match + '-')) continue
          const tch = tb.children ?? []
          params.push({
            match: pm, name: tdsnText(tch.find(x => x.id === 'tdsn')?.data),
            value: f64(tch.find(x => x.id === 'cdat')?.data) ?? 0,
            min: f64(tch.find(x => x.id === 'tdum')?.data), max: f64(tch.find(x => x.id === 'tduM')?.data),
            keys: readKeys(tb, fps),
          })
        }
        effects.push({ match, name, params })
        continue
      }
      if (k.children) walk(k)
    }
  }
  walk(root)
  return effects
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const SYN: Record<string, string[]> = { stops: ['exposure', 'master'], amount: ['amount', 'strength', 'intensity', 'contrast', 'saturation', 'mix'], radius: ['radius', 'size', 'blurriness', 'blurradius'], degrees: ['hue', 'masterhue', 'angle'] }
/** our param that matches an AE param (by name), and the AE value converted to our range */
function mapParam(def: (typeof EFFECT_MAP)[string], p: FfxParam): { key: string; conv: (v: number) => number } | null {
  const n = norm(p.name)
  if (!n) return null
  const hit = def.params.find(q => norm(q.label) === n || norm(q.key) === n)
    ?? def.params.find(q => n.length > 2 && (norm(q.label).includes(n) || n.includes(norm(q.label))))
    ?? def.params.find(q => (SYN[q.key] ?? []).includes(n))
  if (!hit) return null
  const clamp = (v: number) => Math.max(hit.min, Math.min(hit.max, v))
  if (p.min !== undefined && p.max !== undefined && p.max > p.min && (p.min < hit.min - 1e-9 || p.max > hit.max + 1e-9)) {
    // different scale (e.g. AE -150..150 vs ours -1..1). Both around 0 → scale from 0 (keeps 0 = no change); else range → range
    if (p.min <= 0 && p.max >= 0 && hit.min <= 0 && hit.max >= 0) {
      const ka = Math.max(Math.abs(p.min), Math.abs(p.max)), ko = Math.max(Math.abs(hit.min), Math.abs(hit.max))
      return { key: hit.key, conv: v => clamp((v / ka) * ko) }
    }
    return { key: hit.key, conv: v => clamp(hit.min + ((v - p.min!) / (p.max! - p.min!)) * (hit.max - hit.min)) }
  }
  return { key: hit.key, conv: clamp }
}

/** .ffx → our effects with the preset's values and keyframes (keyframe times relative to the preset start). */
export function ffxToEffects(buf: Uint8Array, fps = 30): { effects: EffectInstance[]; added: string[]; unsupported: string[] } {
  if (latin.decode(buf.subarray(0, 4)) !== 'RIFX') throw new Error('Not an After Effects preset (RIFX header missing)')
  let read: FfxEffect[] = []
  try { read = ffxReadEffects(buf, fps) } catch { read = [] }
  if (!read.length) read = ffxEffectNames(buf).filter(n => !/-\d{4}$/.test(n)).map(n => ({ match: n, name: n, params: [] }))
  const effects: EffectInstance[] = [], added: string[] = [], unsupported: string[] = []
  for (const e of read) {
    const t = typeFor(e.match)
    const def = t ? EFFECT_MAP[t] : undefined
    if (!def) { if (!unsupported.includes(e.name)) unsupported.push(e.name); continue }
    const fx: EffectInstance = { id: uid('fx'), type: t!, enabled: true, params: Object.fromEntries(def.params.map(p => [p.key, p.default])), paramKeyframes: {} }
    for (const p of e.params) {
      const m = mapParam(def, p)
      if (!m) continue
      fx.params[m.key] = m.conv(p.value)
      if (p.keys && p.keys.length > 1) fx.paramKeyframes[m.key] = p.keys.map(k => ({ id: uid('kf'), time: Math.max(0, k.time), value: m.conv(k.value), easing: 'linear' as const }))
    }
    effects.push(fx)
    if (!added.includes(def.name)) added.push(def.name)
  }
  return { effects, added, unsupported }
}

/** Apply a .ffx preset to the selected layers: effects WITH their values and keyframes (start at the CTI, like AE). */
export async function applyFfxPreset(file: File): Promise<{ added: string[]; unsupported: string[] }> {
  const st = useEditorStore.getState()
  const r = ffxToEffects(new Uint8Array(await file.arrayBuffer()), st.doc.composition.fps || 30)
  const ids = st.selectedClipIds.length ? st.selectedClipIds : st.selectedClipId ? [st.selectedClipId] : []
  if (!ids.length) throw new Error('Select a layer first, then apply the preset')
  applyPreset({ id: 'tmp', name: file.name, source: 'ffx', effects: [], unsupported: r.unsupported, payload: { effects: r.effects, keyframes: [] }, installedAt: 0 })
  return { added: r.added, unsupported: r.unsupported }
}

// ------------------------------------------------------------------ preset library (Effects & Presets › Animation Presets)


export interface PresetEntry {
  id: string
  name: string
  /** 'ffx' = installed After Effects preset; 'native' = saved from a layer here. */
  source: 'ffx' | 'native'
  effects: string[]
  unsupported: string[]
  /** native presets carry the full effect settings and keyframes */
  payload?: { effects: EffectInstance[]; keyframes: KeyframeTrack[]; expressions?: Record<string, string> }
  installedAt: number
}

const PDB = 'anime-studio-presets'
function pdb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(PDB, 1)
    r.onupgradeneeded = () => { r.result.createObjectStore('presets', { keyPath: 'id' }) }
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
  })
}
async function ptx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await pdb()
  return new Promise((res, rej) => {
    const t = d.transaction('presets', mode)
    const req = fn(t.objectStore('presets'))
    t.oncomplete = () => res(req ? (req as IDBRequest<T>).result : undefined)
    t.onerror = () => rej(t.error)
  })
}
const plisteners = new Set<() => void>()
export function onPresetsChange(cb: () => void) { plisteners.add(cb); return () => { plisteners.delete(cb) } }
const pchanged = () => plisteners.forEach(f => f())

export async function listPresets(): Promise<PresetEntry[]> {
  return ((await ptx<PresetEntry[]>('readonly', s => s.getAll()).catch(() => [])) ?? []).sort((a, b) => a.name.localeCompare(b.name))
}
export async function removePreset(id: string) { await ptx('readwrite', s => { s.delete(id) }); pchanged() }

/** Install .ffx (After Effects) or .aspreset (AnimeStudio) files into the library. */
export async function installPresetFiles(files: File[]): Promise<PresetEntry[]> {
  const out: PresetEntry[] = []
  for (const f of files) {
    const name = f.name.replace(/\.(ffx|aspreset|json)$/i, '')
    let e: PresetEntry
    if (/\.ffx$/i.test(f.name)) {
      const r = ffxToEffects(new Uint8Array(await f.arrayBuffer()), useEditorStore.getState().doc.composition.fps || 30)
      e = { id: `ffx.${name}`, name, source: 'ffx', effects: r.effects.map(x => x.type), unsupported: r.unsupported, payload: { effects: r.effects, keyframes: [] }, installedAt: Date.now() }
    } else {
      const j = JSON.parse(await f.text())
      if (j?.format !== 'anime-studio-preset') throw new Error(`${f.name} is not an AnimeStudio preset`)
      e = { ...(j.preset as PresetEntry), id: `native.${name}`, name, source: 'native', installedAt: Date.now() }
    }
    await ptx('readwrite', s => { s.put(e) })
    out.push(e)
  }
  pchanged()
  return out
}

/** Animation › Save Animation Preset: effects + keyframes + expressions of the selected layer. */
export async function saveLayerAsPreset(clip: Clip, name: string): Promise<PresetEntry> {
  const t0 = [...clip.keyframes.flatMap(k => k.keyframes.map(x => x.time)), ...clip.effects.flatMap(fx => Object.values(fx.paramKeyframes ?? {}).flat().map(x => x.time))].reduce((a, b) => Math.min(a, b), Infinity)
  const shift = Number.isFinite(t0) ? t0 : 0
  const e: PresetEntry = {
    id: `native.${name}`, name, source: 'native', effects: clip.effects.map(x => x.type), unsupported: [], installedAt: Date.now(),
    payload: {
      effects: (JSON.parse(JSON.stringify(clip.effects)) as EffectInstance[]).map(fx => ({ ...fx, paramKeyframes: Object.fromEntries(Object.entries(fx.paramKeyframes ?? {}).map(([k, v]) => [k, v.map(x => ({ ...x, time: x.time - shift }))])) })),
      keyframes: clip.keyframes.map(k => ({ property: k.property, keyframes: k.keyframes.map(x => ({ ...x, time: x.time - shift })) })),
      expressions: clip.expressions ? { ...clip.expressions } : undefined,
    },
  }
  await ptx('readwrite', s => { s.put(e) }); pchanged()
  return e
}
export function downloadPreset(e: PresetEntry) {
  const blob = new Blob([JSON.stringify({ format: 'anime-studio-preset', version: 1, preset: e }, null, 2)], { type: 'application/json' })
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${e.name}.aspreset`; a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

/** Apply a library preset to the selected layers (keyframes start at the CTI, like AE). */
export function applyPreset(e: PresetEntry): number {
  const st = useEditorStore.getState()
  const ids = st.selectedClipIds.length ? st.selectedClipIds : st.selectedClipId ? [st.selectedClipId] : []
  if (!ids.length) throw new Error('Select a layer first, then apply the preset')
  const now = playbackEngine.currentTime
  st.mutate(d => {
    for (const c of d.clips) {
      if (!ids.includes(c.id)) continue
      if (e.payload) {
        const remap = new Map<string, string>()
        const at = Math.max(0, now - c.start)
        for (const fx of e.payload.effects) {
          const nid = uid('fx'); remap.set(fx.id, nid)
          const copy: EffectInstance = { ...JSON.parse(JSON.stringify(fx)), id: nid }
          for (const k of Object.keys(copy.paramKeyframes ?? {})) copy.paramKeyframes[k] = copy.paramKeyframes[k].map(x => ({ ...x, id: uid('kf'), time: x.time + at }))
          c.effects.push(copy)
        }
        for (const tr of e.payload.keyframes) {
          let prop = tr.property
          for (const [o, n] of remap) prop = prop.replace(`effect:${o}:`, `effect:${n}:`)
          const kfs = tr.keyframes.map(k => ({ ...k, id: uid('kf'), time: k.time + at }))
          const ex = c.keyframes.find(k => k.property === prop)
          if (ex) { ex.keyframes = [...ex.keyframes.filter(k => !kfs.some(n => Math.abs(n.time - k.time) < 1e-4)), ...kfs].sort((a, b) => a.time - b.time) }
          else c.keyframes.push({ property: prop, keyframes: kfs })
        }
        if (e.payload.expressions) c.expressions = { ...(c.expressions ?? {}), ...e.payload.expressions }
      } else {
        for (const t of e.effects) {
          const def = EFFECT_MAP[t]
          if (def) c.effects.push({ id: uid('fx'), type: t, enabled: true, params: Object.fromEntries(def.params.map(p => [p.key, p.default])), paramKeyframes: {} })
        }
      }
    }
  })
  return ids.length
}
