'use client'
/**
 * "The AI is building your edit": while an AI template / direct replace runs, two glowing cursors
 * fly over the real workspace (Project → Timeline → Effects → Viewer…), grab, drop and tweak,
 * with a caption of what is going on. Pure animation over the UI: no real clicks, no controls.
 */
import { createPortal } from 'react-dom'
import { useEffect, useRef, useState } from 'react'

type Spot = 'project' | 'timeline' | 'effects' | 'viewer' | 'controls'
const STEPS: { from: Spot; to: Spot; say: string }[] = [
  { from: 'viewer', to: 'timeline', say: 'Mirando la referencia cuadro a cuadro…' },
  { from: 'timeline', to: 'timeline', say: 'Marcando cortes y beats' },
  { from: 'project', to: 'timeline', say: 'Llevando un clip a su escena' },
  { from: 'timeline', to: 'timeline', say: 'Recortando al mejor momento' },
  { from: 'effects', to: 'timeline', say: 'Aplicando un efecto' },
  { from: 'controls', to: 'controls', say: 'Ajustando parámetros' },
  { from: 'timeline', to: 'timeline', say: 'Poniendo keyframes de Time Remap' },
  { from: 'viewer', to: 'viewer', say: 'Copiando shakes y zooms de la cámara' },
  { from: 'effects', to: 'timeline', say: 'Flashes y capa de ajuste' },
  { from: 'viewer', to: 'viewer', say: 'Comparando con el original…' },
]

/** what the AI is really doing now (its progress message) → which panels the cursor works in */
type Kind = 'cuts' | 'clips' | 'speed' | 'fx' | 'color' | 'camera' | 'compare' | 'look'
function kindOf(phase: string): Kind {
  const p = phase.toLowerCase()
  if (/compar|similit|puntaje|ajustando escena/.test(p)) return 'compare'
  if (/color|cc|look/.test(p)) return 'color'
  if (/personaje|reencuadr|encuadr|c[aá]mara|shake|zoom|movim/.test(p)) return 'camera'
  if (/precomp|twixtor|remap|velocidad|lent|interpol|fluid/.test(p)) return 'speed'
  if (/efecto|flash|ajuste|transici|texto|glitch/.test(p)) return 'fx'
  if (/clip|escena|momento|armando|reemplaz|perfil/.test(p)) return 'clips'
  if (/corte|beat|m[uú]sica|bpm|analiz|cuadro|referencia|midiendo|decod/.test(p)) return 'cuts'
  return 'look'
}
export interface BuildFacts { cuts?: number[]; clips?: string[]; effects?: string[]; shakes?: number[] }
const tc = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`
function stepFor(k: Kind, f: BuildFacts, i: number): { from: Spot; to: Spot; say: string } {
  const pick = <T,>(a: T[] | undefined) => (a && a.length ? a[i % a.length] : undefined)
  switch (k) {
    case 'cuts': { const t = pick(f.cuts); return { from: 'viewer', to: 'timeline', say: t !== undefined ? `Corte en ${tc(t)}` : 'Marcando cortes y beats' } }
    case 'clips': { const c = pick(f.clips), t = pick(f.cuts); return { from: 'project', to: 'timeline', say: c ? `“${c.slice(0, 28)}” → escena ${t !== undefined ? tc(t) : ''}` : 'Llevando un clip a su escena' } }
    case 'speed': return { from: 'timeline', to: 'timeline', say: 'Time Remap + Twixtor: cámara lenta' }
    case 'fx': { const e = pick(f.effects); return { from: 'effects', to: 'timeline', say: e ? `Aplicando ${e}` : 'Aplicando efectos' } }
    case 'color': return { from: 'effects', to: 'controls', say: 'Igualando el color al original' }
    case 'camera': { const t = pick(f.shakes); return { from: 'viewer', to: 'viewer', say: t !== undefined ? `Shake en ${tc(t)}` : 'Copiando la cámara' } }
    case 'compare': return { from: 'viewer', to: 'controls', say: 'Comparando con el original y corrigiendo' }
    default: return STEPS[i % STEPS.length]
  }
}

function rectOf(s: Spot): DOMRect | null {
  const panels = [...document.querySelectorAll<HTMLElement>('.ae-panel')].filter(p => p.offsetWidth > 40 && p.offsetHeight > 40)
  const pick = (f: (p: HTMLElement, r: DOMRect) => boolean) => { const p = panels.find(x => f(x, x.getBoundingClientRect())); return p?.getBoundingClientRect() ?? null }
  const H = window.innerHeight
  if (s === 'timeline') return pick((_, r) => r.top > H * 0.45 && r.width > window.innerWidth * 0.5)
  if (s === 'effects') return document.querySelector<HTMLElement>('.ae-panel[data-dock="right"]')?.getBoundingClientRect() ?? null
  if (s === 'project' || s === 'controls') return document.querySelector<HTMLElement>('.ae-panel[data-dock="left"]')?.getBoundingClientRect() ?? null
  // viewer: the widest panel in the upper half without a dock side
  return panels.filter(p => !p.dataset.dock && p.getBoundingClientRect().top < H * 0.45).map(p => p.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? null
}
function pointIn(s: Spot): { x: number; y: number } {
  const r = rectOf(s) ?? new DOMRect(window.innerWidth * 0.3, window.innerHeight * 0.3, window.innerWidth * 0.4, window.innerHeight * 0.4)
  return { x: r.left + r.width * (0.2 + Math.random() * 0.6), y: r.top + 30 + (r.height - 40) * (0.15 + Math.random() * 0.7) }
}

export function AIBuildOverlay({ phase, progress, facts = {} }: { phase: string; progress: number; facts?: BuildFacts }) {
  const [step, setStep] = useState<{ from: Spot; to: Spot; say: string }>(STEPS[0])
  const live = useRef({ phase, facts })
  live.current = { phase, facts }
  const [a, setA] = useState(() => pointIn('viewer'))
  const [b, setB] = useState(() => pointIn('timeline'))
  const [grab, setGrab] = useState(false)
  const [ghost, setGhost] = useState<{ x: number; y: number } | null>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    let i = 0
    const timers: ReturnType<typeof setTimeout>[] = []
    const later = (ms: number, f: () => void) => timers.push(setTimeout(() => alive.current && f(), ms))
    const run = () => {
      const st = stepFor(kindOf(live.current.phase), live.current.facts, i)
      setStep(st)
      const p0 = pointIn(st.from), p1 = pointIn(st.to)
      setA(p0); setGrab(false); setGhost(null)
      later(700, () => { setGrab(true); if (st.from !== st.to) setGhost(p0) })
      later(900, () => { setA(p1); if (st.from !== st.to) setGhost(p1) })
      later(1800, () => { setGrab(false); setGhost(null) })
      setB(pointIn(i % 2 ? 'timeline' : 'viewer'))
      i++
      later(2300, run)
    }
    run()
    return () => { alive.current = false; timers.forEach(clearTimeout) }
  }, [])
  const st = step
  return createPortal(
    <div className="fixed inset-0 z-[400] pointer-events-none" aria-hidden>
      <style>{`@keyframes asPulse{0%,100%{box-shadow:0 0 0 0 rgba(167,139,250,.6)}50%{box-shadow:0 0 0 10px rgba(167,139,250,0)}}`}</style>
      {ghost && (
        <div className="absolute w-[120px] h-[22px] rounded-[3px] bg-violet-500/30 border border-violet-300/60 transition-all duration-[900ms] ease-in-out"
          style={{ left: ghost.x + 12, top: ghost.y + 12 }} />
      )}
      <Cursor x={a.x} y={a.y} grab={grab} label="AnimeStudio IA" say={st.say} />
      <Cursor x={b.x} y={b.y} grab={false} label="Análisis" small />
      <div className="absolute left-1/2 -translate-x-1/2 bottom-6 px-4 py-2 rounded-full bg-[#1b1530]/90 border border-violet-500/50 text-[12px] text-violet-100 shadow-xl flex items-center gap-3">
        <span className="w-2 h-2 rounded-full bg-violet-400" style={{ animation: 'asPulse 1.2s infinite' }} />
        <span className="max-w-[46vw] truncate">{phase}</span>
        <span className="as-mono text-violet-300">{Math.round(progress * 100)}%</span>
      </div>
    </div>,
    document.body,
  )
}

function Cursor({ x, y, grab, label, say, small }: { x: number; y: number; grab: boolean; label: string; say?: string; small?: boolean }) {
  return (
    <div className="absolute transition-all duration-[900ms] ease-in-out" style={{ left: x, top: y, opacity: small ? 0.75 : 1 }}>
      <svg width={small ? 16 : 22} height={small ? 16 : 22} viewBox="0 0 24 24" style={{ filter: 'drop-shadow(0 0 6px rgba(167,139,250,.9))', transform: grab ? 'scale(0.85)' : 'none', transition: 'transform .15s' }}>
        <path d="M3 2l7.5 19 2.6-7.4L21 11z" fill={small ? '#f472b6' : '#a78bfa'} stroke="#fff" strokeWidth="1.3" strokeLinejoin="round" />
      </svg>
      <div className={`ml-4 -mt-1 px-1.5 py-[1px] rounded text-[10px] font-semibold text-white whitespace-nowrap ${small ? 'bg-pink-500/90' : 'bg-violet-500/90'}`}>{label}</div>
      {say && <div className="ml-4 mt-1 px-2 py-1 rounded-md bg-[#141020]/95 border border-violet-500/40 text-[11px] text-zinc-100 whitespace-nowrap shadow-lg">{say}</div>}
    </div>
  )
}
