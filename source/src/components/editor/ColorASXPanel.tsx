'use client'
/**
 * ColorASX — professional grading panel (wheels, primaries, curves, hue curves).
 * Writes regular effect instances (casx_*) on the selected clip, so everything is
 * undoable, keyframable, saved with the project and rendered in exports.
 */
import { useRef, useState } from 'react'
import { useEditorStore } from '@/lib/store/editorStore'
import { uid } from '@/lib/engine/types'
import { defaultParams } from '@/lib/engine/effects'
import { CASX_WHEELS, CASX_CURVE_CH, CASX_CURVE_X, CASX_HUES, CASX_HUE_MODES, wheelToRgb, rgbToWheel, lutIdToParams, paramsToLutId, cubeToAtlas } from '@/lib/engine/colorasx'
import { putLut, onLutLoaded } from '@/lib/engine/lutLibrary'
import { playbackEngine } from '@/lib/engine/playback'

// a clip LUT that finishes loading from IndexedDB must not stay hidden behind cached frames
if (typeof window !== 'undefined') onLutLoaded(() => playbackEngine.clearCache())
const LUT_NAMES_KEY = 'casx-lut-names'
const lutNames = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(LUT_NAMES_KEY) ?? '{}') } catch { return {} } }
import { SectionTitle } from './ui-bits'

type FxType = 'casx_primaries' | 'casx_curves' | 'casx_huecurves' | 'casx_lut'

function useCasx() {
  const doc = useEditorStore(s => s.doc)
  const selectedClipId = useEditorStore(s => s.selectedClipId)
  const mutate = useEditorStore(s => s.mutate)
  const clip = doc.clips.find(c => c.id === selectedClipId)
  const fx = (t: FxType) => clip?.effects?.find(e => e.type === t)
  const get = (t: FxType, k: string) => fx(t)?.params[k] ?? defaultParams(t)[k] ?? 0
  const set = (t: FxType, vals: Record<string, number>, label = `~casx:${t}`) => {
    if (!clip) return
    mutate(d => {
      const c = d.clips.find(c => c.id === clip.id)
      if (!c) return
      c.effects = c.effects ?? []
      let e = c.effects.find(e => e.type === t)
      if (!e) { e = { id: uid('fx'), type: t, enabled: true, params: defaultParams(t), paramKeyframes: {} }; c.effects.push(e) }
      Object.assign(e.params, vals)
    }, label)
  }
  const toggle = (t: FxType) => mutate(d => { const e = d.clips.find(c => c.id === clip?.id)?.effects?.find(e => e.type === t); if (e) e.enabled = !e.enabled })
  const reset = (t: FxType, keys?: string[]) => {
    const def = defaultParams(t)
    set(t, keys ? Object.fromEntries(keys.map(k => [k, def[k]])) : def, `casx-reset:${t}`)
  }
  return { clip, fx, get, set, toggle, reset }
}

// ---------------------------------------------------------------- Colour wheel
function Wheel({ name, rgb, master, onChange, onReset }: {
  name: string; rgb: [number, number, number]; master: number
  onChange: (rgb: [number, number, number] | null, master: number | null) => void; onReset: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const S = 92
  const p = rgbToWheel(...rgb)
  const drag = (ev: React.PointerEvent) => {
    const el = ref.current!
    el.setPointerCapture(ev.pointerId)
    const fine = ev.shiftKey ? 0.25 : 1
    const r0 = el.getBoundingClientRect()
    const start = { x: ev.clientX, y: ev.clientY, px: p.x, py: p.y }
    const move = (e: PointerEvent) => {
      let x: number, y: number
      x = start.px + ((e.clientX - start.x) / (r0.width / 2)) * fine
      y = start.py - ((e.clientY - start.y) / (r0.height / 2)) * fine
      const d = Math.min(1, Math.hypot(x, y)); const a = Math.atan2(y, x)
      const ang = ((a / (Math.PI * 2)) + 1) % 1
      onChange(wheelToRgb(ang, d), null)
    }
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up) }
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up)
  }
  const fmt = (v: number) => (v >= 0 ? '+' : '') + v.toFixed(2)
  return (
    <div className="flex flex-col items-center gap-1 select-none">
      <div className="text-[10px] uppercase tracking-wide text-zinc-400">{name}</div>
      <div ref={ref} onPointerDown={drag} onDoubleClick={onReset} title="Arrastra para balancear color (Shift = fino). Doble clic = reset"
        className="relative rounded-full cursor-crosshair touch-none"
        style={{ width: S, height: S, background: 'radial-gradient(circle, rgba(40,40,40,1) 0%, rgba(40,40,40,0) 70%), conic-gradient(from 90deg, #f44, #f4f, #44f, #4ff, #4f4, #ff4, #f44)', boxShadow: 'inset 0 0 0 1px rgba(255,255,255,.15)' }}>
        <div className="absolute w-px h-full left-1/2 bg-white/10" /><div className="absolute h-px w-full top-1/2 bg-white/10" />
        <div className="absolute w-3 h-3 -ml-1.5 -mt-1.5 rounded-full border-2 border-white shadow"
          style={{ left: `${50 + p.x * 50}%`, top: `${50 - p.y * 50}%` }} />
      </div>
      <input type="range" min={-1} max={1} step={0.001} value={master} className="w-[92px]" title="Master (rueda de luminancia)"
        onChange={e => onChange(null, +e.target.value)} onDoubleClick={() => onChange(null, 0)} />
      <div className="text-[9px] as-mono text-zinc-500 leading-tight text-center">
        <span className="text-red-400">{fmt(rgb[0])}</span> <span className="text-green-400">{fmt(rgb[1])}</span> <span className="text-sky-400">{fmt(rgb[2])}</span><br />Y {fmt(master)}
      </div>
    </div>
  )
}

function Slider({ label, k, min, max, step = 0.001, t, c }: { label: string; k: string; min: number; max: number; step?: number; t: FxType; c: ReturnType<typeof useCasx> }) {
  const v = c.get(t, k)
  return (
    <div className="flex items-center gap-2 py-0.5">
      <span className="w-20 text-[11px] text-zinc-400">{label}</span>
      <input type="range" min={min} max={max} step={step} value={v} className="flex-1" onChange={e => c.set(t, { [k]: +e.target.value })}
        onDoubleClick={() => c.reset(t, [k])} />
      <span className="w-11 text-right text-[10px] as-mono text-zinc-400">{v.toFixed(2)}</span>
    </div>
  )
}

// ---------------------------------------------------------------- Curve editor
function CurveEditor({ values, color, periodic, range, onChange, labels }: {
  values: number[]; color: string; periodic?: boolean; range: [number, number]
  onChange: (i: number, v: number) => void; labels?: string[]
}) {
  const ref = useRef<SVGSVGElement>(null)
  const W = 240, H = 160, n = values.length
  const [lo, hi] = range
  const xs = periodic ? values.map((_, i) => i / n) : CASX_CURVE_X
  const toY = (v: number) => H - ((v - lo) / (hi - lo)) * H
  const pts = (() => {
    // Catmull-Rom sampling, matches the shader
    const cr = (a: number, b: number, c: number, d: number, t: number) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (-a + 3 * b - 3 * c + d) * t * t * t)
    const k = (i: number) => periodic ? values[((i % n) + n) % n] : i < 0 ? 2 * values[0] - values[1] : i >= n ? 2 * values[n - 1] - values[n - 2] : values[i]
    const out: string[] = []
    for (let s = 0; s <= 96; s++) {
      const x = s / 96
      const seg = periodic ? x * n : x * (n - 1)
      const i = Math.min(Math.floor(seg), periodic ? n - 1 : n - 2), t = seg - i
      out.push(`${x * W},${toY(cr(k(i - 1), k(i), k(i + 1), k(i + 2), t))}`)
    }
    return out.join(' ')
  })()
  const drag = (i: number) => (ev: React.PointerEvent) => {
    const svg = ref.current!; svg.setPointerCapture(ev.pointerId)
    const move = (e: PointerEvent) => {
      const r = svg.getBoundingClientRect()
      const v = lo + (1 - Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))) * (hi - lo)
      onChange(i, Math.round(v * 1000) / 1000)
    }
    const up = () => { svg.removeEventListener('pointermove', move); svg.removeEventListener('pointerup', up) }
    svg.addEventListener('pointermove', move); svg.addEventListener('pointerup', up)
  }
  return (
    <svg ref={ref} viewBox={`0 0 ${W} ${H}`} className="w-full rounded-lg bg-black/40 touch-none" style={{ aspectRatio: `${W}/${H}` }}>
      {[0.25, 0.5, 0.75].map(g => <g key={g}><line x1={g * W} x2={g * W} y1={0} y2={H} stroke="#ffffff14" /><line y1={g * H} y2={g * H} x1={0} x2={W} stroke="#ffffff14" /></g>)}
      {periodic && <rect x={0} y={H - 4} width={W} height={4} fill="url(#casxhue)" />}
      <defs><linearGradient id="casxhue">{['#f00', '#ff0', '#0f0', '#0ff', '#00f', '#f0f', '#f00'].map((c, i) => <stop key={i} offset={i / 6} stopColor={c} />)}</linearGradient></defs>
      {!periodic && <line x1={0} y1={H} x2={W} y2={0} stroke="#ffffff22" strokeDasharray="3 3" />}
      {periodic && <line x1={0} y1={toY(0)} x2={W} y2={toY(0)} stroke="#ffffff22" strokeDasharray="3 3" />}
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} />
      {values.map((v, i) => (
        <circle key={i} cx={xs[i] * W} cy={toY(v)} r={5} fill={color} stroke="#000" className="cursor-ns-resize" onPointerDown={drag(i)}>
          {labels && <title>{labels[i]}</title>}
        </circle>
      ))}
    </svg>
  )
}

// ---------------------------------------------------------------- Panel
export function ColorASXPanel() {
  const c = useCasx()
  const [page, setPage] = useState<'primaries' | 'curves' | 'hue' | 'lut'>('primaries')
  const lutRef = useRef<HTMLInputElement>(null)
  const toast = useEditorStore(s => s.toast)
  const [ch, setCh] = useState<(typeof CASX_CURVE_CH)[number]>('m')
  const [hm, setHm] = useState<(typeof CASX_HUE_MODES)[number]['key']>('hs')
  if (!c.clip) return <div className="p-3 text-xs text-zinc-500">Selecciona un clip para usar ColorASX.</div>

  const head = (t: FxType, title: string) => {
    const e = c.fx(t)
    return (
      <div className="flex items-center gap-2 mt-1 mb-2">
        <SectionTitle>{title}</SectionTitle>
        <div className="ml-auto flex gap-1">
          {e && <button className={`px-2 py-0.5 rounded-md text-[10px] gbtn ${e.enabled ? 'text-emerald-400' : 'text-zinc-500'}`} onClick={() => c.toggle(t)} title="Bypass (antes / después)">{e.enabled ? 'ON' : 'OFF'}</button>}
          <button className="px-2 py-0.5 rounded-md text-[10px] gbtn text-zinc-400" onClick={() => c.reset(t)}>Reset</button>
        </div>
      </div>
    )
  }
  const loadLut = async (file: File) => {
    try {
      const text = await file.text()
      if (!cubeToAtlas(text)) { toast({ kind: 'error', title: 'LUT .cube inválido', detail: 'Solo LUTs 3D .cube (tamaño 2–128)' }); return }
      const id = await putLut(text)
      const p = lutIdToParams(id)
      if (!p) return
      const names = lutNames(); names[id] = file.name.replace(/\.cube$/i, ''); localStorage.setItem(LUT_NAMES_KEY, JSON.stringify(names))
      c.set('casx_lut', p, 'casx-lut')
      toast({ kind: 'success', title: `LUT aplicado al clip (${file.name})`, detail: 'Se guarda con el proyecto y sale en la exportación' })
    } catch (e) {
      toast({ kind: 'error', title: 'No se pudo cargar el LUT', detail: e instanceof Error ? e.message : String(e) })
    }
  }
  const lutFx = c.fx('casx_lut')
  const lutId = lutFx ? paramsToLutId(lutFx.params) : null
  const chColor = { m: '#e5e5e5', r: '#f87171', g: '#4ade80', b: '#60a5fa' }

  return (
    <div className="p-3 pb-10">
      <div className="flex gap-1 mb-3">
        {([['primaries', 'Primaries'], ['curves', 'Curves'], ['hue', 'Hue Curves'], ['lut', 'LUT']] as const).map(([k, l]) => (
          <button key={k} onClick={() => setPage(k)} className={`flex-1 py-1.5 rounded-lg text-[11px] ${page === k ? 'bg-violet-500/30 text-white' : 'gbtn text-zinc-400'}`}>{l}</button>
        ))}
      </div>

      {page === 'primaries' && (<>
        {head('casx_primaries', 'Color Wheels')}
        <div className="grid grid-cols-2 gap-3 justify-items-center">
          {CASX_WHEELS.map(w => (
            <Wheel key={w} name={w}
              rgb={[c.get('casx_primaries', `${w}_r`), c.get('casx_primaries', `${w}_g`), c.get('casx_primaries', `${w}_b`)]}
              master={c.get('casx_primaries', `${w}_y`)}
              onChange={(rgb, m) => c.set('casx_primaries', rgb ? { [`${w}_r`]: rgb[0], [`${w}_g`]: rgb[1], [`${w}_b`]: rgb[2] } : { [`${w}_y`]: m ?? 0 })}
              onReset={() => c.reset('casx_primaries', [`${w}_r`, `${w}_g`, `${w}_b`, `${w}_y`])} />
          ))}
        </div>
        <SectionTitle>Primaries</SectionTitle>
        <Slider c={c} t="casx_primaries" label="Temp" k="temp" min={-1} max={1} />
        <Slider c={c} t="casx_primaries" label="Tint" k="tint" min={-1} max={1} />
        <Slider c={c} t="casx_primaries" label="Contrast" k="contrast" min={-1} max={1} />
        <Slider c={c} t="casx_primaries" label="Pivot" k="pivot" min={0} max={1} />
        <Slider c={c} t="casx_primaries" label="Saturation" k="sat" min={0} max={2} />
        <Slider c={c} t="casx_primaries" label="Hue" k="hue" min={-180} max={180} step={0.1} />
        <Slider c={c} t="casx_primaries" label="Lum Mix" k="lummix" min={0} max={1} />
        <Slider c={c} t="casx_primaries" label="Color Boost" k="boost" min={-1} max={1} />
        <Slider c={c} t="casx_primaries" label="Shadows" k="shadows" min={-1} max={1} />
        <Slider c={c} t="casx_primaries" label="Highlights" k="highlights" min={-1} max={1} />
        <Slider c={c} t="casx_primaries" label="Key Mix" k="mix" min={0} max={1} />
        <div className="text-[10px] text-zinc-600 mt-2">Doble clic en una rueda o slider = reset. Shift al arrastrar = ajuste fino. Los valores se pueden animar desde Effect Controls.</div>
      </>)}

      {page === 'curves' && (<>
        {head('casx_curves', 'Custom Curves')}
        <div className="flex gap-1 mb-2">
          {CASX_CURVE_CH.map(k => (
            <button key={k} onClick={() => setCh(k)} className={`flex-1 py-1 rounded-md text-[11px] ${ch === k ? 'bg-white/15' : 'gbtn'}`} style={{ color: chColor[k] }}>{k === 'm' ? 'Y' : k.toUpperCase()}</button>
          ))}
        </div>
        <CurveEditor color={chColor[ch]} range={[0, 1]}
          values={CASX_CURVE_X.map((_, i) => c.get('casx_curves', `${ch}${i}`))}
          onChange={(i, v) => c.set('casx_curves', { [`${ch}${i}`]: v })} />
        <div className="flex gap-2 mt-2">
          <button className="flex-1 py-1.5 rounded-lg gbtn text-[11px] text-zinc-400" onClick={() => c.reset('casx_curves', CASX_CURVE_X.map((_, i) => `${ch}${i}`))}>Reset canal</button>
        </div>
        <Slider c={c} t="casx_curves" label="Key Mix" k="mix" min={0} max={1} />
      </>)}

      {page === 'hue' && (<>
        {head('casx_huecurves', 'Hue Curves')}
        <div className="flex gap-1 mb-2">
          {CASX_HUE_MODES.map(m => (
            <button key={m.key} onClick={() => setHm(m.key)} className={`flex-1 py-1 rounded-md text-[10px] ${hm === m.key ? 'bg-white/15 text-white' : 'gbtn text-zinc-400'}`}>{m.label}</button>
          ))}
        </div>
        <CurveEditor periodic color="#c4b5fd" range={hm === 'hh' ? [-60, 60] : [-1, 1]} labels={CASX_HUES}
          values={CASX_HUES.map((_, i) => c.get('casx_huecurves', `${hm}${i}`))}
          onChange={(i, v) => c.set('casx_huecurves', { [`${hm}${i}`]: v })} />
        <div className="grid grid-cols-6 text-[9px] text-zinc-500 text-center mt-1">{CASX_HUES.map(h => <span key={h}>{h}</span>)}</div>
        <div className="flex gap-2 mt-2">
          <button className="flex-1 py-1.5 rounded-lg gbtn text-[11px] text-zinc-400" onClick={() => c.reset('casx_huecurves', CASX_HUES.map((_, i) => `${hm}${i}`))}>Reset curva</button>
        </div>
        <Slider c={c} t="casx_huecurves" label="Key Mix" k="mix" min={0} max={1} />
      </>)}

      {page === 'lut' && (<>
        {head('casx_lut', 'LUT del clip')}
        <input ref={lutRef} type="file" accept=".cube,text/plain" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void loadLut(f); e.target.value = '' }} />
        {lutId ? (<>
          <div className="text-[11px] text-zinc-300 mb-1.5">Activo: <b>{lutNames()[lutId] ?? 'LUT'}</b></div>
          <Slider c={c} t="casx_lut" label="Intensity" k="mix" min={0} max={1} />
          <div className="flex gap-2 mt-2">
            <button className="flex-1 py-2 rounded-xl gbtn text-zinc-300 text-xs" onClick={() => lutRef.current?.click()}>Reemplazar…</button>
            <button className="flex-1 py-2 rounded-xl gbtn text-red-400 text-xs" onClick={() => c.reset('casx_lut')}>Quitar</button>
          </div>
        </>) : (
          <button className="w-full py-2.5 rounded-xl gbtn text-zinc-300 text-sm" onClick={() => lutRef.current?.click()}>Importar LUT .cube</button>
        )}
        <div className="text-[10px] text-zinc-600 mt-2">Afecta solo al clip seleccionado (el LUT de &quot;Looks &amp; LUT&quot; afecta a toda la composición). Se aplica en el orden de la pila de efectos, como un nodo.</div>
      </>)}
    </div>
  )
}
