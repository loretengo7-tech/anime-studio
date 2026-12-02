'use client'
import { useState } from 'react'
import { ACCENTS, PALETTES, fileToBg, loadAppearance, saveAppearance, type Appearance } from '@/lib/ui/appearance'
import { SectionTitle } from './ui-bits'
import { Palette } from 'lucide-react'

export function AppearancePanel() {
  const [a, setA] = useState<Appearance>(() => loadAppearance())
  const set = (p: Partial<Appearance>) => { const n = { ...a, ...p }; setA(n); saveAppearance(n) }
  return (
    <div className="mb-3">
      <SectionTitle><Palette size={11} className="inline mr-1 text-violet-400" /> Apariencia</SectionTitle>
      <div className="text-[10px] text-zinc-500 mb-1">Color de acento</div>
      <div className="flex gap-1.5 mb-2 items-center">
        {ACCENTS.map(c => <button key={c} onClick={() => set({ accent: c })} className="w-5 h-5 rounded-full border-2" style={{ background: c, borderColor: a.accent === c ? '#fff' : 'transparent' }} />)}
        <input type="color" value={a.accent} onChange={e => set({ accent: e.target.value })} className="w-6 h-5 bg-transparent" />
      </div>
      <div className="text-[10px] text-zinc-500 mb-1">Tema</div>
      <div className="grid grid-cols-3 gap-1 mb-2">
        {Object.entries(PALETTES).map(([k, p]) => (
          <button key={k} onClick={() => set({ palette: k })} className="rounded px-1.5 py-1 text-[10px] text-left border"
            style={{ background: p.panel2, borderColor: a.palette === k ? a.accent : p.panel3 }}>{p.name}</button>
        ))}
      </div>
      <div className="text-[10px] text-zinc-500 mb-1">Fondo (imagen de anime o la que quieras)</div>
      <div className="flex gap-1.5 mb-2">
        <label className="ae-btn cursor-pointer text-[11px] px-2 py-1 rounded" style={{ background: 'var(--ae-panel-3)' }}>
          Elegir imagen…
          <input type="file" accept="image/*" className="hidden" onChange={async e => { const f = e.target.files?.[0]; if (f) set({ bgImage: await fileToBg(f) }); e.target.value = '' }} />
        </label>
        {a.bgImage && <button className="text-[11px] px-2 py-1 rounded" style={{ background: 'var(--ae-panel-3)' }} onClick={() => set({ bgImage: null })}>Quitar fondo</button>}
      </div>
      {a.bgImage && (<>
        <label className="flex items-center gap-2 text-[10px] text-zinc-400 mb-1">Opacidad de paneles
          <input type="range" min={0.3} max={1} step={0.02} value={a.panelOpacity} onChange={e => set({ panelOpacity: +e.target.value })} className="flex-1" />
        </label>
        <label className="flex items-center gap-2 text-[10px] text-zinc-400">Desenfoque del fondo
          <input type="range" min={0} max={20} step={1} value={a.blur} onChange={e => set({ blur: +e.target.value })} className="flex-1" />
        </label>
      </>)}
      <button className="mt-2 text-[10px] text-zinc-500 underline" onClick={() => set({ accent: '#8b5cf6', palette: 'default', bgImage: null, panelOpacity: 0.82, blur: 0 })}>Restablecer</button>
    </div>
  )
}
