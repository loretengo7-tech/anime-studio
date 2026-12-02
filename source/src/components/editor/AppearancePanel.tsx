'use client'
import { useState } from 'react'
import { ACCENTS, PALETTES, DEF_APPEARANCE, fileToBg, saveBgVideo, loadAppearance, saveAppearance, type Appearance } from '@/lib/ui/appearance'
import { SectionTitle } from './ui-bits'
import { Palette } from 'lucide-react'

export function AppearancePanel() {
  const [a, setA] = useState<Appearance>(() => loadAppearance())
  const [err, setErr] = useState('')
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
      <div className="text-[10px] text-zinc-500 mb-1">Fondo (imagen o video de anime, o lo que quieras)</div>
      <div className="flex gap-1.5 mb-2">
        <label className="ae-btn cursor-pointer text-[11px] px-2 py-1 rounded" style={{ background: 'var(--ae-panel-3)' }}>
          Elegir imagen…
          <input type="file" accept="image/*" className="hidden" onChange={async e => { const f = e.target.files?.[0]; if (f) set({ bgImage: await fileToBg(f), bgKind: 'image' }); e.target.value = '' }} />
        </label>
        <label className="ae-btn cursor-pointer text-[11px] px-2 py-1 rounded" style={{ background: 'var(--ae-panel-3)' }}>
          Elegir video…
          <input type="file" accept="video/mp4,video/webm,video/quicktime" className="hidden" onChange={async e => {
            const f = e.target.files?.[0]; e.target.value = ''
            if (!f) return
            try { setErr(''); await saveBgVideo(f); set({ bgImage: 'idb:video', bgKind: 'video' }) } catch (x) { setErr(x instanceof Error ? x.message : String(x)) }
          }} />
        </label>
        {a.bgImage && <button className="text-[11px] px-2 py-1 rounded" style={{ background: 'var(--ae-panel-3)' }} onClick={() => set({ bgImage: null })}>Quitar fondo</button>}
      </div>
      {a.bgImage && (<>
        <label className="flex items-center gap-2 text-[10px] text-zinc-400 mb-1">Opacidad de paneles
          <input type="range" min={0.3} max={1} step={0.02} value={a.panelOpacity} onChange={e => set({ panelOpacity: +e.target.value })} className="flex-1" />
        </label>
        <label className="flex items-center gap-2 text-[10px] text-zinc-400 mb-1">Desenfoque del fondo
          <input type="range" min={0} max={20} step={1} value={a.blur} onChange={e => set({ blur: +e.target.value })} className="flex-1" />
        </label>
        <div className="text-[10px] text-zinc-500 mt-2 mb-1">Encuadre del fondo</div>
        <div className="flex gap-1 mb-1">
          {(['cover', 'contain', 'fill'] as const).map(f => <button key={f} onClick={() => set({ bgFit: f })} className="text-[10px] px-2 py-0.5 rounded border"
            style={{ borderColor: (a.bgFit ?? 'cover') === f ? a.accent : 'var(--ae-panel-3)' }}>{f === 'cover' ? 'Cubrir' : f === 'contain' ? 'Contener' : 'Estirar'}</button>)}
        </div>
        {([['bgX', 'Posición X', -100, 100, 0.5], ['bgY', 'Posición Y', -100, 100, 0.5], ['bgScale', 'Escala', 0.2, 4, 0.01], ['bgRotate', 'Rotación', -180, 180, 0.5],
          ['bgOpacity', 'Opacidad', 0, 1, 0.01], ['bgDim', 'Oscurecer', 0, 0.9, 0.01]] as const).map(([k, l, mn, mx, st]) => (
          <label key={k} className="flex items-center gap-2 text-[10px] text-zinc-400 mb-1">
            <span className="w-16 shrink-0">{l}</span>
            <input type="range" min={mn} max={mx} step={st} value={(a[k] as number | undefined) ?? (DEF_APPEARANCE[k] as number)} onChange={e => set({ [k]: +e.target.value } as Partial<Appearance>)} className="flex-1" />
            <span className="w-9 text-right tabular-nums">{Number((a[k] as number | undefined) ?? (DEF_APPEARANCE[k] as number)).toFixed(k === 'bgScale' || k === 'bgOpacity' || k === 'bgDim' ? 2 : 0)}</span>
          </label>
        ))}
        <button className="text-[10px] text-zinc-500 underline" onClick={() => set({ bgX: 0, bgY: 0, bgScale: 1, bgRotate: 0, bgOpacity: 1, bgFit: 'cover', bgDim: 0 })}>Centrar encuadre</button>
      </>)}
      {err && <div className="text-[10px] text-red-400 mt-1">{err}</div>}
      <button className="mt-2 text-[10px] text-zinc-500 underline" onClick={() => set({ ...DEF_APPEARANCE })}>Restablecer</button>
    </div>
  )
}
