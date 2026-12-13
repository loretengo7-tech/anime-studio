'use client'
/**
 * AE-style Effect Controls for EVERY effect in the registry (core, FX pack, Sapphire-style,
 * ColorASX…), driven only by each EffectDef's params, so new effects get it for free.
 *
 *  - twirl (collapse) per effect, fx on/off, reorder, duplicate, reset, delete
 *  - per property: stopwatch (animate on/off), keyframe at playhead, ◀ / ▶ jump to keyframes,
 *    double-click the name = reset to default, hot-text value (drag / click to type)
 *  - checkboxes for toggles, menus for choices, a dial for angles
 *  - Compositing Options › Effect Opacity (keyframable), like AE
 */
import { useRef, useState } from 'react'
import type { Clip, EffectInstance } from '@/lib/engine/types'
import { EFFECT_MAP } from '@/lib/engine/effects'
import { evalEffectParam } from '@/lib/engine/keyframes'
import { FX_OPACITY_KEY, effectOpacity } from '@/lib/engine/effectOpacity'
import { playbackEngine } from '@/lib/engine/playback'
import { NumberInput } from './ui-bits'
import { Trash2, ArrowUp, ArrowDown, Copy, RotateCcw, ChevronRight, ChevronLeft, Timer } from 'lucide-react'

export interface EffectControlsApi {
  update: (fxId: string, key: string, value: number, type: string) => void
  toggleKf: (fxId: string, key: string, value: number) => void
  setAnimated: (fxId: string, key: string, on: boolean, value: number) => void
  resetParam: (fxId: string, key: string, value: number) => void
  move: (fxId: string, dir: -1 | 1) => void
  duplicate: (fxId: string) => void
  reset: (fxId: string) => void
  toggle: (fxId: string) => void
  remove: (fxId: string) => void
}

const collapsed = new Set<string>()
const compOpen = new Set<string>()

const isAngle = (label: string, min: number, max: number) => /\b(angle|rotation|deg)\b|°|\(deg/i.test(label) && max - min >= 90

function AngleDial({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const drag = (e: React.PointerEvent) => {
    const el = ref.current!; el.setPointerCapture(e.pointerId)
    const r = el.getBoundingClientRect()
    const at = (ev: PointerEvent | React.PointerEvent) => {
      const a = (Math.atan2(ev.clientY - (r.top + r.height / 2), ev.clientX - (r.left + r.width / 2)) * 180) / Math.PI + 90
      const turns = Math.floor(value / 360)
      let v = turns * 360 + ((a + 360) % 360)
      if (ev.shiftKey) v = Math.round(v / 45) * 45
      onChange(v)
    }
    at(e)
    const move = (ev: PointerEvent) => at(ev)
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up) }
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up)
  }
  return (
    <div ref={ref} onPointerDown={drag} title="Arrastrá para girar (Shift = 45°)" className="relative w-5 h-5 rounded-full border border-zinc-500 shrink-0 cursor-pointer touch-none">
      <div className="absolute left-1/2 top-1/2 w-px h-2 bg-amber-400 origin-bottom" style={{ transform: `translate(-50%, -100%) rotate(${value}deg)` }} />
    </div>
  )
}

function ParamRow({ clip, fx, pkey, label, min, max, step, def, kind, choices, localTime, api }: {
  clip: Clip; fx: EffectInstance; pkey: string; label: string; min: number; max: number; step: number; def: number
  kind?: string; choices?: string[]; localTime: number; api: EffectControlsApi
}) {
  const v = pkey === FX_OPACITY_KEY ? effectOpacity(fx, localTime) * 100 : evalEffectParam(fx, pkey, localTime)
  const kfs = fx.paramKeyframes?.[pkey] ?? []
  const animated = kfs.length > 0
  const fps = 30
  const onKf = animated && kfs.some(k => Math.abs(k.time - localTime) < 1 / (fps * 2))
  const prev = [...kfs].reverse().find(k => k.time < localTime - 1e-4)
  const next = kfs.find(k => k.time > localTime + 1e-4)
  const set = (nv: number) => api.update(fx.id, pkey, pkey === FX_OPACITY_KEY ? nv / 100 : nv, fx.type)
  const jump = (t: number) => playbackEngine.seek(clip.start + t)
  const changed = Math.abs(v - (pkey === FX_OPACITY_KEY ? 100 : def)) > 1e-6
  return (
    <div className="flex items-center gap-1.5 py-[3px] text-[11px] group">
      <button title={animated ? 'Quitar animación (borra keyframes)' : 'Animar (stopwatch)'} className={`shrink-0 ${animated ? 'text-amber-400' : 'text-zinc-600 hover:text-zinc-300'}`}
        onClick={() => api.setAnimated(fx.id, pkey, !animated, pkey === FX_OPACITY_KEY ? v / 100 : v)}>
        <Timer size={12} />
      </button>
      <span className={`w-[92px] shrink-0 truncate cursor-default ${changed ? 'text-zinc-200' : 'text-zinc-400'}`} title={`${label} — doble clic: valor por defecto`}
        onDoubleClick={() => api.resetParam(fx.id, pkey, pkey === FX_OPACITY_KEY ? 1 : def)}>{label}</span>
      <div className="flex-1 min-w-0 flex items-center gap-1.5">
        {choices ? (
          <select className="ginput !py-0 !text-[11px] flex-1 min-w-0" value={Math.round(v)} onChange={e => set(Number(e.target.value))}>
            {choices.map((c, i) => <option key={i} value={i}>{c}</option>)}
          </select>
        ) : kind === 'toggle' ? (
          <input type="checkbox" checked={v > 0.5} onChange={e => set(e.target.checked ? 1 : 0)} />
        ) : (<>
          {isAngle(label, min, max) && <AngleDial value={v} onChange={set} />}
          <input className="as-range flex-1 min-w-0" type="range" min={min} max={max} step={step} value={Math.max(min, Math.min(max, v))} onChange={e => set(parseFloat(e.target.value))} />
          <NumberInput value={v} min={min} max={max} step={step} onChange={set} />
        </>)}
      </div>
      <div className={`flex items-center shrink-0 ${animated ? '' : 'invisible group-hover:visible'}`}>
        <button className="text-zinc-500 disabled:opacity-25" disabled={!prev} onClick={() => prev && jump(prev.time)} title="Keyframe anterior"><ChevronLeft size={11} /></button>
        <button title="Agregar / quitar keyframe en el playhead" onClick={() => api.toggleKf(fx.id, pkey, pkey === FX_OPACITY_KEY ? v / 100 : v)} className="w-4 h-4 flex items-center justify-center">
          <span className="as-kf" style={{ background: onKf ? '#f59e0b' : 'transparent', borderColor: animated ? '#f59e0b' : '#71717a' }} />
        </button>
        <button className="text-zinc-500 disabled:opacity-25" disabled={!next} onClick={() => next && jump(next.time)} title="Keyframe siguiente"><ChevronRight size={11} /></button>
      </div>
    </div>
  )
}

export function EffectControls({ clip, localTime, api }: { clip: Clip; localTime: number; api: EffectControlsApi }) {
  const [, force] = useState(0)
  const redraw = () => force(x => x + 1)
  return (
    <>
      {clip.effects.map((fx, fi) => {
        const def = EFFECT_MAP[fx.type]
        if (!def) return null
        const open = !collapsed.has(fx.id)
        const comp = compOpen.has(fx.id)
        const op = effectOpacity(fx, localTime)
        return (
          <div key={fx.id} className={`mb-2 rounded-lg border glass-soft ${fx.enabled ? '' : 'opacity-60'}`}>
            <div className="flex items-center gap-1 px-1.5 py-1">
              <button className="text-zinc-400 shrink-0" onClick={() => { if (open) collapsed.add(fx.id); else collapsed.delete(fx.id); redraw() }} aria-label="Mostrar / ocultar propiedades">
                <ChevronRight size={13} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
              </button>
              <button title="fx: activar / desactivar el efecto" onClick={() => api.toggle(fx.id)}
                className={`text-[10px] font-bold italic px-1 rounded shrink-0 ${fx.enabled ? 'text-amber-300 bg-amber-400/15' : 'text-zinc-600 bg-zinc-700/30'}`}>fx</button>
              <span className="text-xs text-zinc-200 font-medium truncate flex-1" title={def.description}>{fx.displayName ?? def.name}</span>
              {op < 0.999 && <span className="text-[9px] text-zinc-500 as-mono">{Math.round(op * 100)}%</span>}
              <div className="flex items-center gap-0.5 shrink-0">
                <button className="p-0.5 text-zinc-500 disabled:opacity-30" disabled={fi === 0} onClick={() => api.move(fx.id, -1)} aria-label="Subir efecto" title="Subir"><ArrowUp size={12} /></button>
                <button className="p-0.5 text-zinc-500 disabled:opacity-30" disabled={fi === clip.effects.length - 1} onClick={() => api.move(fx.id, 1)} aria-label="Bajar efecto" title="Bajar"><ArrowDown size={12} /></button>
                <button className="p-0.5 text-zinc-500" onClick={() => api.duplicate(fx.id)} aria-label="Duplicar efecto" title="Duplicar"><Copy size={12} /></button>
                <button className="p-0.5 text-zinc-500" onClick={() => api.reset(fx.id)} aria-label="Reset efecto" title="Reset"><RotateCcw size={12} /></button>
                <button className="p-0.5 text-red-400" onClick={() => api.remove(fx.id)} aria-label="Quitar efecto" title="Quitar"><Trash2 size={12} /></button>
              </div>
            </div>
            {open && (
              <div className="px-1.5 pb-1.5">
                {def.params.map(p => (
                  <ParamRow key={p.key} clip={clip} fx={fx} pkey={p.key} label={p.label} min={p.min} max={p.max} step={p.step} def={p.default}
                    kind={(p as { kind?: string }).kind} choices={p.choices} localTime={localTime} api={api} />
                ))}
                <button className="flex items-center gap-1 text-[10.5px] text-zinc-500 mt-1" onClick={() => { if (comp) compOpen.delete(fx.id); else compOpen.add(fx.id); redraw() }}>
                  <ChevronRight size={11} className={`transition-transform ${comp ? 'rotate-90' : ''}`} /> Compositing Options
                </button>
                {comp && (
                  <ParamRow clip={clip} fx={fx} pkey={FX_OPACITY_KEY} label="Effect Opacity %" min={0} max={100} step={1} def={100} localTime={localTime} api={api} />
                )}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}
