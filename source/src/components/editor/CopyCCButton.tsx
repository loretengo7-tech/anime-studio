'use client'
/**
 * Top-right "Copy CC" (owner / admin only): detects the reference edit in the project
 * (the template / music video) or asks for one, then matches the colour of the
 * selected layers — or every clip layer when nothing is selected — automatically.
 */
import { useState } from 'react'
import { Palette, Loader2 } from 'lucide-react'
import { useAccount } from '@/lib/account/account'
import { useEditorStore } from '@/lib/store/editorStore'
import { playbackEngine } from '@/lib/engine/playback'
import type { AssetMeta } from '@/lib/engine/types'
import { copyColorToLayersReport } from '@/lib/ai/directReplace'
import { importFiles } from './ae/aeActions'

function detectReference(): AssetMeta | null {
  const d = useEditorStore.getState().doc
  // the edit used as template: a VIDEO asset that plays as the audio/music layer
  for (const c of d.clips) {
    if (c.kind !== 'audio') continue
    const a = d.assets.find(x => x.id === (c as { assetId?: string }).assetId)
    if (a?.kind === 'video') return a
  }
  return null
}

export function CopyCCButton() {
  const role = useAccount(s => s.plan?.role)
  const [busy, setBusy] = useState<string | null>(null)
  if (role !== 'owner' && role !== 'admin') return null

  const apply = async (ref: AssetMeta) => {
    const s = useEditorStore.getState()
    // the reference edit is the SOURCE of the colour: never grade its own layers (nor a pre-comp
    // that only holds it) — the grade goes to the clips of the timeline
    const usesRef = (c: { kind: string; assetId?: string; precompId?: string }, depth = 0): boolean => {
      if (c.assetId === ref.id) return true
      if (c.kind === 'precomp' && depth < 4) {
        const pc = s.doc.precomps?.find(p => p.id === c.precompId)
        const vis = (pc?.clips ?? []).filter(x => x.kind === 'video' || x.kind === 'image' || x.kind === 'precomp')
        return vis.length > 0 && vis.every(x => usesRef(x as never, depth + 1))
      }
      return false
    }
    const gradable = (c: (typeof s.doc.clips)[number]) => (c.kind === 'video' || c.kind === 'image' || c.kind === 'precomp') && !usesRef(c as never)
    const sel = s.selectedClipIds.length ? s.selectedClipIds : s.selectedClipId ? [s.selectedClipId] : []
    const allLayers = [...s.doc.clips, ...(s.doc.precomps ?? []).flatMap(p => p.clips)]
    let ids = sel.filter(id => { const c = allLayers.find(x => x.id === id); return !!c && gradable(c) })
    // nothing selected, or only the edit itself selected → every clip of the timeline
    if (!ids.length) ids = s.doc.clips.filter(gradable).map(c => c.id)
    if (!ids.length) { s.toast({ kind: 'error', title: 'Copy CC', detail: 'No hay clips para igualar.' }); return }
    try {
      setBusy('Midiendo…')
      const r = await copyColorToLayersReport(s.doc, ref, ids, 1, phase => setBusy(phase))
      if (!r.applied) { s.toast({ kind: 'error', title: 'Copy CC no aplicó nada', detail: `No encontré video en: ${r.skipped.slice(0, 4).join(', ') || 'las capas'}` }); return }
      s.replaceDoc(r.doc, true); playbackEngine.clearCache(); playbackEngine.seek(playbackEngine.currentTime)
      const own = r.pairs.filter(p => p.kind === 'clip').length, web = r.pairs.filter(p => p.kind === 'trace')
      const how = r.method === 'pairs'
        ? `CC medido exacto con ${r.pairs.length} escena(s) original(es)${own ? ` · ${own} de tus clips` : ''}${web.length ? ` · ${web.length} de trace.moe (${[...new Set(web.map(p => p.label))].slice(0, 2).join(', ')})` : ''}.`
        : `Método aproximado (no encontré las escenas originales).${r.notes.length ? ` ${r.notes[0]}` : ''}`
      s.toast({ kind: 'success', title: `Copy CC aplicado a ${r.applied} capa(s)`, detail: `${how} Ajustalo en Effect Controls.${r.skipped.length ? ` Sin video: ${r.skipped.slice(0, 3).join(', ')}` : ''}` })
    } catch (e) {
      s.toast({ kind: 'error', title: 'Copy CC falló', detail: e instanceof Error ? e.message : String(e) })
    } finally { setBusy(null) }
  }
  const run = () => {
    const ref = detectReference()
    if (ref) { void apply(ref); return }
    // no template in the project: pick the edit whose colour you want
    const i = document.createElement('input'); i.type = 'file'; i.accept = 'video/*,.mkv,.mov,image/*'
    i.onchange = async () => {
      if (!i.files?.length) return
      const [a] = await importFiles(i.files)
      if (a) void apply(a)
    }
    i.click()
  }
  return (
    <button className="gbtn h-[24px] px-2.5 text-[12px] mr-1.5 flex items-center gap-1 !text-pink-200 !border-pink-500/50" disabled={!!busy} onClick={run}
      title="Copy CC (staff): copia el color del edit/template a tus clips seleccionados (o a todos)">
      {busy ? <Loader2 size={13} className="animate-spin" /> : <Palette size={13} />} {busy ?? 'Copy CC'}
    </button>
  )
}
