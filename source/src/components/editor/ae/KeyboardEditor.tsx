'use client'
/** Keyboard Shortcuts editor (AE-style): click a shortcut, press the new combo. */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { SHORTCUTS, getBinding, setBinding, isCustom, resetAll, conflictsFor, comboOf, prettyCombo, subscribeShortcuts } from '@/lib/ui/shortcuts'

let ver = 0
const sub = (f: () => void) => subscribeShortcuts(() => { ver++; f() })

export function KeyboardEditor() {
  useSyncExternalStore(sub, () => ver, () => 0)
  const [rec, setRec] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [warn, setWarn] = useState<{ id: string; combo: string; with: string[] } | null>(null)

  useEffect(() => {
    if (!rec) return
    const h = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopImmediatePropagation()
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) { setRec(null); return }
      const combo = comboOf(e)
      if (!combo) return
      const cs = conflictsFor(combo, rec)
      if (cs.length) { setWarn({ id: rec, combo, with: cs.map(c => c.label) }); setRec(null); return }
      setBinding(rec, combo); setRec(null)
    }
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
  }, [rec])

  const groups = [...new Set(SHORTCUTS.map(s => s.group))]
  const ql = q.toLowerCase()
  return (
    <div className="p-3 text-[12px] w-[600px] max-w-full">
      <div className="flex gap-2 mb-2 items-center">
        <input className="aet-input flex-1" placeholder="Buscar comando…" value={q} onChange={e => setQ(e.target.value)} />
        <button className="ae-btn px-2 py-1" onClick={() => { if (confirm('¿Restablecer todos los atajos a los de After Effects?')) resetAll() }}>Restablecer AE</button>
      </div>
      <p className="text-zinc-500 text-[11px] mb-2">Hacé click en un atajo y presioná la nueva combinación (Esc cancela). Se guarda en este equipo.</p>
      {warn && (
        <div className="mb-2 p-2 rounded border border-amber-500/60 bg-amber-500/10 text-amber-200">
          <b>{prettyCombo(warn.combo)}</b> ya está usado por: {warn.with.join(', ')}.
          <div className="mt-1 flex gap-2">
            <button className="ae-btn px-2" onClick={() => { for (const c of conflictsFor(warn.combo, warn.id)) setBinding(c.id, '') ; setBinding(warn.id, warn.combo); setWarn(null) }}>Reasignar igual (quita el otro)</button>
            <button className="ae-btn px-2" onClick={() => setWarn(null)}>Cancelar</button>
          </div>
        </div>
      )}
      <div className="max-h-[60vh] overflow-auto pr-1">
        {groups.map(g => {
          const items = SHORTCUTS.filter(s => s.group === g && (!ql || s.label.toLowerCase().includes(ql) || prettyCombo(getBinding(s.id)).toLowerCase().includes(ql)))
          if (!items.length) return null
          return (
            <div key={g} className="mb-2">
              <div className="text-zinc-400 font-semibold text-[11px] uppercase tracking-wide py-1">{g}</div>
              {items.map(s => {
                const b = getBinding(s.id), dup = b && conflictsFor(b, s.id).length > 0
                return (
                  <div key={s.id} className="flex items-center gap-3 py-[3px] border-b border-[#2c2c2c]">
                    <span className="flex-1 text-zinc-300">{s.label}</span>
                    <button className={`w-44 text-left as-mono text-[11px] px-2 py-[2px] rounded border ${rec === s.id ? 'border-violet-400 text-violet-300' : dup ? 'border-red-500 text-red-300' : 'border-[#3a3a3a] ' + (isCustom(s.id) ? 'text-sky-300' : 'text-amber-300')}`}
                      onClick={() => { setWarn(null); setRec(s.id) }} title={dup ? 'Conflicto con otro comando' : undefined}>
                      {rec === s.id ? 'Presioná teclas…' : b ? prettyCombo(b) : '— sin asignar —'}
                    </button>
                    <button className="text-zinc-500 hover:text-zinc-200 w-5" disabled={!isCustom(s.id)} title="Volver al de After Effects" onClick={() => setBinding(s.id, null)}>{isCustom(s.id) ? '↺' : ''}</button>
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>
    </div>
  )
}
