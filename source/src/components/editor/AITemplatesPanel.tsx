'use client'
/**
 * ANIME STUDIO — AI Templates: turn a reference edit into a template, then fill it
 * with your own clips.
 */
import { useMemo, useRef, useState } from 'react'
import { useEditorStore } from '@/lib/store/editorStore'
import type { AssetMeta } from '@/lib/engine/types'
import { ProGate } from './AccountPanel'
import {
  analyzeReference, requestTemplate, reviseTemplate, trimEndCard, buildTemplateProject, fillTemplate, clearTemplate,
  listTemplates, saveTemplate, deleteTemplate, type EditAnalysis, type TemplateSpec, type SavedTemplate,
} from '@/lib/ai/editTemplate'
import { importFiles } from './ae/aeActions'
import { directReplace, copyColorToLayers } from '@/lib/ai/directReplace'
import type { MatchReport } from '@/lib/ai/templateMatch'
import { useAccount } from '@/lib/account/account'
import { mediaManager } from '@/lib/media/mediaManager'
import { playbackEngine } from '@/lib/engine/playback'
import { AIBuildOverlay, type BuildFacts } from './AIBuildOverlay'
import { Wand2, Loader2, Upload, Shuffle, Eraser, Sparkles, Trash2, Film , Square } from 'lucide-react'

/** Measured camera of one shot, in words (what the editor will rebuild). */
function describeMotion(m: { shake: number; travel: number; zoom: number }, energy: number): string {
  const out: string[] = []
  if (m.shake > 6) out.push(`shake fuerte (${m.shake.toFixed(0)} px)`)
  else if (m.shake > 1.5) out.push(`shake suave (${m.shake.toFixed(1)} px)`)
  if (Math.abs(m.zoom) > 0.02) out.push(`zoom ${m.zoom > 0 ? 'in' : 'out'} ${Math.round(Math.abs(m.zoom) * 100)}%`)
  if (m.travel > 6) out.push(`paneo ${Math.round(m.travel)} px`)
  if (energy > 8) out.push('acción rápida')
  return out.length ? out.join(' · ') : 'cámara quieta'
}

export function AITemplatesPanel() {
  return <ProGate feature="AI Templates"><AITemplatesInner /></ProGate>
}

function AITemplatesInner() {
  const doc = useEditorStore(s => s.doc)
  const toast = useEditorStore(s => s.toast)
  const videos = doc.assets.filter(a => a.kind === 'video' && !a.missingPath)
  const [refId, setRefId] = useState<string>('')
  const ref = videos.find(v => v.id === refId) ?? videos[0]
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState<{ phase: string; progress: number } | null>(null)
  const [facts, setFacts] = useState<BuildFacts>({})
  const [result, setResult] = useState<{ spec: TemplateSpec; analysis: EditAnalysis; ref: AssetMeta } | null>(null)
  const [lib, setLib] = useState<SavedTemplate[]>(() => listTemplates())
  const abort = useRef<AbortController | null>(null)
  const cancelled = useRef(false)
  const hasKey = true // access is checked by ProGate + the server

  const slots = doc.clips.filter(c => c.templateSlot)
  const filled = slots.filter(c => c.kind !== 'solid').length
  const refInDoc = new Set(doc.clips.filter(c => c.kind === 'audio').map(c => (c as { assetId?: string }).assetId))
  const userClips = useMemo(() => doc.assets.filter(a => (a.kind === 'video' || a.kind === 'image') && !a.missingPath && !refInDoc.has(a.id)), [doc.assets, doc.clips]) // eslint-disable-line react-hooks/exhaustive-deps

  const run = async () => {
    if (!ref) return
    cancelled.current = false
    abort.current = new AbortController()
    try {
      setBusy({ phase: 'Opening the edit…', progress: 0.02 })
      const analysis = await analyzeReference(ref, p => setBusy({ phase: p.phase, progress: p.progress * 0.5 }), () => cancelled.current)
      setBusy({ phase: `Claude is studying ${analysis.segments.length} shots, ${analysis.frames.length} frames…`, progress: 0.55 })
      const spec = await requestTemplate(analysis, notes, abort.current.signal)
      setResult({ spec, analysis, ref })
      setLib([saveTemplate(spec, analysis, ref), ...lib.filter(x => x.id !== '')].slice(0, 30))
      toast({ kind: 'ai', title: `Template ready: ${spec.name}`, detail: `${spec.segments.length} slots · ${analysis.bpm ? `${analysis.bpm} BPM` : 'no beat detected'} — press “Create template project”` })
    } catch (e) {
      if (!cancelled.current) toast({ kind: 'error', title: 'Template failed', detail: e instanceof Error ? e.message : String(e) })
    } finally { setBusy(null); abort.current = null }
  }
  const stop = () => { cancelled.current = true; abort.current?.abort() }

  const create = async (spec: TemplateSpec, analysis: Omit<EditAnalysis, 'frames'> & { frames?: EditAnalysis['frames'] }, refAsset: AssetMeta) => {
    const built = buildTemplateProject(spec, { ...analysis, frames: analysis.frames ?? [] }, refAsset)
    const { openProjectDoc } = await import('./HomeScreen')
    await openProjectDoc(built)
    toast({ kind: 'success', title: `Opened “${built.name}”`, detail: 'Import your clips (drop them anywhere) and press “Fill slots with my clips”.' })
  }

  const fill = (shuffle: boolean) => {
    const s = useEditorStore.getState()
    const r = fillTemplate(s.doc, userClips, { shuffle })
    if (!r.filled) { toast({ kind: 'error', title: 'Nothing to fill', detail: userClips.length ? 'This project has no template slots.' : 'Import your clips first (drop them anywhere).' }); return }
    for (const a of userClips) mediaManager.registerAsset(a)
    s.replaceDoc(r.doc, true)
    playbackEngine.clearCache()
    toast({ kind: 'success', title: `Filled ${r.filled} slots`, detail: `${userClips.length} clip${userClips.length > 1 ? 's' : ''} · press Shuffle for another mix` })
  }
  const plan = useAccount(st => st.plan)
  const staff = plan?.role === 'owner' || plan?.role === 'admin'
  const [cc, setCC] = useState(false)
  const [ccAmt, setCcAmt] = useState(0.8)
  const [warns, setWarns] = useState<string[]>([])
  const [match, setMatch] = useState<MatchReport | null>(null)
  const direct = async (spec0: TemplateSpec, analysis0: Omit<EditAnalysis, 'frames'> & { frames?: EditAnalysis['frames'] }, refAsset: AssetMeta) => {
    const { spec, a: analysis } = trimEndCard(spec0, analysis0)
    const clipsIn = useEditorStore.getState().doc.assets.filter(x => (x.kind === 'video' || x.kind === 'image') && !x.missingPath && x.id !== refAsset.id && !refInDoc.has(x.id))
    if (!clipsIn.length) { toast({ kind: 'error', title: 'Importá tus clips primero', detail: 'Arrastralos a la app; el template no se agrega al timeline.' }); return }
    try {
      setBusy({ phase: 'Preparando…', progress: 0 })
      // real data of this template for the live animation
      setFacts({
        cuts: (analysis.segments ?? []).map(s => s.start).filter(t => t > 0.05),
        clips: clipsIn.map(c => c.name),
        effects: [...new Set(spec.segments.flatMap(s => s.effects.map(e => e.type.replace(/^(sx_|pro_)/, '').replace(/_/g, ' '))))],
        shakes: spec.segments.map((s, i) => (s.shake > 0.05 ? analysis.segments[i]?.start : undefined)).filter((t): t is number => t !== undefined),
      })
      const r = await directReplace(spec, { ...analysis, frames: analysis.frames ?? [] }, refAsset, clipsIn, { copyCC: staff && cc, ccAmount: ccAmt }, (phase, progress) => setBusy({ phase, progress }))
      for (const a of clipsIn) mediaManager.registerAsset(a)
      const { openProjectDoc } = await import('./HomeScreen')
      await openProjectDoc(r.doc)
      setWarns(r.warnings)
      // compare & correct: render with the export compositor, measure every scene against the
      // template (colour, camera, flashes, blur, glow, aberration) and tune until they match
      setMatch(null)
      try {
        const { matchTemplate } = await import('@/lib/ai/templateMatch')
        const m = await matchTemplate(useEditorStore.getState().doc, analysis, refAsset, { maxIter: 4 }, (phase, progress) => setBusy({ phase, progress }))
        let best = m
        const avg = (x: MatchReport) => x.scenes.reduce((t, s) => t + s.after, 0) / Math.max(1, x.scenes.length)
        // still off after number tuning → Claude fixes the structure of those scenes, rebuild, re-measure, keep the better one
        // still off after number tuning → Claude fixes the structure of those scenes, rebuild, re-measure;
        // up to 5 rounds, each one starts from the best version so far and sees what earlier rounds tried
        let bestSpec = spec
        const tried: string[] = []
        for (let round = 1; round <= 5 && !best.report.passAll && analysis.frames?.length; round++) {
          try {
            const failing = best.report.scenes.filter(s => !s.pass).map(s => ({ i: s.i, start: s.start, end: s.end, score: Math.round(s.after), off: s.metrics.filter(x => !x.ok).map(x => ({ label: x.label, ref: +x.ref.toFixed(3), got: +x.after.toFixed(3), tolerance: +x.tol.toFixed(3) })) }))
            setBusy({ phase: `Claude corrigiendo ${failing.length} escena(s) · ronda ${round}/5…`, progress: 0.9 })
            const spec2 = await reviseTemplate(bestSpec, { ...analysis, frames: analysis.frames }, failing, tried)
            const r2 = await directReplace(spec2, { ...analysis, frames: analysis.frames }, refAsset, clipsIn, { copyCC: staff && cc, ccAmount: ccAmt }, (phase, progress) => setBusy({ phase: `Ronda ${round}/5 · ${phase}`, progress }))
            const m2 = await matchTemplate(r2.doc, analysis, refAsset, { maxIter: 4 }, (phase, progress) => setBusy({ phase: `Ronda ${round}/5 · ${phase}`, progress }))
            const before = avg(best.report), after = avg(m2.report)
            tried.push(`round ${round}: score ${before.toFixed(0)} → ${after.toFixed(0)} (${after > before ? 'kept' : 'worse, discarded'})`)
            if (after > before) { best = m2; bestSpec = spec2 } else if (round >= 3) break
          } catch (e) { setWarns(w => [...w, 'Corrección con Claude: ' + (e instanceof Error ? e.message : String(e))]); break }
        }
        useEditorStore.getState().replaceDoc(best.doc, true)
        playbackEngine.clearCache()
        setMatch(best.report)
      } catch (e) { setWarns(w => [...w, 'Comparación con el template: ' + (e instanceof Error ? e.message : String(e))]) }
      toast({ kind: 'success', title: 'Reemplazo directo listo', detail: `${r.scenes} escenas · tus clips al 100 % (el precomp / Twixtor lo hacés vos)${r.warnings.length ? ' · revisá los avisos' : ''}` })
    } catch (e) {
      toast({ kind: 'error', title: 'Reemplazo directo falló', detail: e instanceof Error ? e.message : String(e) })
    } finally { setBusy(null) }
  }
  const copyCCSelected = async () => {
    const s = useEditorStore.getState()
    const ids = s.selectedClipIds.length ? s.selectedClipIds : s.selectedClipId ? [s.selectedClipId] : []
    if (!ref || !ids.length) { toast({ kind: 'error', title: 'Copy CC', detail: 'Elegí el template arriba y seleccioná las capas a igualar.' }); return }
    try {
      setBusy({ phase: 'Copy CC…', progress: 0 })
      const d = await copyColorToLayers(s.doc, ref, ids, ccAmt, (phase, progress) => setBusy({ phase, progress }))
      s.replaceDoc(d, true); playbackEngine.clearCache()
      toast({ kind: 'success', title: `Copy CC aplicado a ${ids.length} capa(s)` })
    } catch (e) { toast({ kind: 'error', title: 'Copy CC falló', detail: e instanceof Error ? e.message : String(e) }) } finally { setBusy(null) }
  }
  const directBox = (onGo: () => void) => (
    <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-2.5 space-y-1.5">
      <div className="text-emerald-200 font-semibold flex items-center gap-1.5"><Wand2 size={13} /> Reemplazo directo</div>
      <div className="text-[11px] text-zinc-400 leading-4">Importá tus clips y listo: la IA elige el mejor momento de cada uno, copia las escenas repetidas del template y arma todo en el timeline. Los clips van tal cual (al 100 %): el precomp, Twixtor y Time Remap los hacés vos; la app copia los efectos, transiciones, cámara y textos del template. Si el formato es distinto (vertical ↔ horizontal) detecta al personaje y reencuadra el clip.</div>
      {staff && (
        <div className="rounded border border-violet-500/40 p-1.5 space-y-1">
          <label className="flex items-center gap-1.5 text-[11px] text-violet-200"><input type="checkbox" checked={cc} onChange={e => setCC(e.target.checked)} /> Copy CC (copiar el color del template) <span className="text-[9px] px-1 rounded bg-violet-500/30">STAFF</span></label>
          <label className="flex items-center gap-1.5 text-[10px] text-zinc-400">Intensidad <input type="range" min={0} max={1} step={0.05} value={ccAmt} onChange={e => setCcAmt(parseFloat(e.target.value))} className="flex-1" /> {Math.round(ccAmt * 100)}%</label>
        </div>
      )}
      <button className="gbtn w-full py-1.5 flex items-center justify-center gap-1.5" onClick={importClips}><Upload size={13} /> Importar mis clips…</button>
      <button className="gbtn gbtn-accent w-full py-2 flex items-center justify-center gap-1.5 font-semibold" disabled={!!busy} onClick={onGo}><Wand2 size={14} /> Armar con mis clips</button>
      {warns.map((w, i) => <div key={i} className="text-[11px] text-amber-300 leading-4">⚠ {w}</div>)}
      {match && (
        <div className="rounded border border-zinc-700 p-1.5 space-y-1">
          <div className="text-[11px] text-zinc-300 font-semibold">Comparación con el template {match.passAll ? '✓' : ''} <span className="font-normal text-zinc-500">· {match.iterations} pasada(s) · {(match.ms / 1000).toFixed(1)} s</span></div>
          {match.scenes.map(sc => (
            <details key={sc.i} className="text-[11px]">
              <summary className={sc.pass ? 'text-emerald-300 cursor-pointer' : 'text-amber-300 cursor-pointer'}>
                Escena {sc.i + 1} ({sc.start.toFixed(2)}–{sc.end.toFixed(2)} s): {sc.before} → {sc.after} {sc.pass ? '✓' : '⚠'}
              </summary>
              <table className="w-full text-[10px] text-zinc-400 mt-0.5">
                <tbody>
                  {sc.metrics.map(m => (
                    <tr key={m.key} className={m.ok ? '' : 'text-amber-300'}>
                      <td>{m.label}</td><td className="text-right">{m.ref.toFixed(3)}</td><td className="text-right">{m.before.toFixed(3)}</td><td className="text-right">{m.after.toFixed(3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {sc.actions.length > 0 && <div className="text-[10px] text-zinc-500 leading-4">{sc.actions.slice(-6).join(' · ')}</div>}
            </details>
          ))}
        </div>
      )}
    </div>
  )
  const clear = () => { const s = useEditorStore.getState(); s.replaceDoc(clearTemplate(s.doc), true); playbackEngine.clearCache() }
  const importClips = () => {
    const i = document.createElement('input'); i.type = 'file'; i.multiple = true; i.accept = 'video/*,image/*,.mkv,.mov'
    i.onchange = () => { if (i.files?.length) void importFiles(i.files) }
    i.click()
  }

  return (
    <div className="p-3 text-[12px] space-y-3 pb-10">
      <h3 className="flex items-center gap-1.5"><Sparkles size={14} className="text-violet-400" /> AI Templates</h3>
      <p className="text-zinc-400 leading-5">Give it an edit you like: the AI measures its cuts, flashes and beats, looks at every shot and rebuilds it as a template. Then drop your clips in and it fills every slot with the same moves, effects and speed ramps.</p>


      {/* ---- 1. reference */}
      <div className="space-y-1.5">
        <div className="text-[10px] uppercase tracking-wider text-zinc-500">1 · Reference edit</div>
        {videos.length ? (
          <select className="ae-vb-select w-full" value={ref?.id ?? ''} onChange={e => setRefId(e.target.value)}>
            {videos.map(v => <option key={v.id} value={v.id}>{v.name} · {v.duration.toFixed(1)}s</option>)}
          </select>
        ) : <div className="text-zinc-500">Import the edit you want to copy (drop it anywhere).</div>}
        <button className="gbtn w-full py-1.5 flex items-center justify-center gap-1.5" onClick={importClips}><Upload size={13} /> Import video…</button>
        <textarea className="ginput w-full text-[12px] p-2 rounded h-14 resize-none" placeholder="Optional notes: “more aggressive”, “keep it calm”, “add glow on drops”…" value={notes} onChange={e => setNotes(e.target.value)} />
        {busy ? (
          <div>
            <AIBuildOverlay phase={busy.phase} progress={busy.progress} facts={facts} />
            <div className="flex items-center gap-2 text-zinc-300"><Loader2 size={13} className="animate-spin" /> {busy.phase}</div>
            <div className="h-1.5 bg-[#333] mt-1.5"><div className="h-full bg-violet-500 transition-all" style={{ width: `${Math.round(busy.progress * 100)}%` }} /></div>
            <button className="gbtn w-full py-1 mt-2 flex items-center justify-center gap-1" onClick={stop}><Square size={11} /> Cancel</button>
          </div>
        ) : (
          <button className="gbtn gbtn-accent w-full py-2 flex items-center justify-center gap-1.5 font-semibold" disabled={!ref || !hasKey} onClick={() => void run()}>
            <Wand2 size={14} /> Analyze &amp; create template
          </button>
        )}
      </div>

      {/* ---- 2. result */}
      {result && (
        <div className="rounded-lg border border-violet-500/40 bg-violet-500/5 p-2.5 space-y-2">
          <div className="text-zinc-100 font-semibold">{result.spec.name}</div>
          {result.spec.summary && <div className="text-zinc-400 leading-4">{result.spec.summary}</div>}
          <div className="flex flex-wrap gap-1">{result.spec.style.map(s => <span key={s} className="text-[10px] px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-200">{s}</span>)}</div>
          <div className="text-[11px] text-zinc-500">{result.spec.segments.length} slots · {result.analysis.flashes.length} flashes · {result.analysis.bpm ? `${result.analysis.bpm} BPM` : 'no beat'} · {result.analysis.duration.toFixed(1)}s</div>
          {(result.analysis.motion?.filter(Boolean).length ?? 0) > 0 && (
            <div className="text-[11px] text-emerald-300/90">Camera moves measured frame by frame in {result.analysis.motion!.filter(m => m && (m.travel > 6 || Math.abs(m.zoom) > 0.02 || m.shake > 1.5)).length} shots — rebuilt as real keyframes.</div>
          )}
          {result.analysis.exact && (
            <div className="text-[11px] text-emerald-300/90">
              Cuadro a cuadro: {result.analysis.cuts.length} cortes exactos · {result.analysis.transitions?.length ?? 0} transiciones copiadas (slide + rebote, flash, blur, lens blur)
              {result.analysis.texts?.length ? ` · ${result.analysis.texts.length} texto${result.analysis.texts.length > 1 ? 's' : ''} en su lugar` : ''}
              {result.analysis.speed?.some(x => x?.frozen) ? ' · cámara lenta con desaceleración' : ''}
            </div>
          )}
          {result.spec.instructions?.length > 0 && (
            <div className="rounded border border-white/10 p-2">
              <div className="text-[11px] text-violet-200 font-semibold mb-1">Cómo armarlo</div>
              <ol className="list-decimal pl-4 space-y-0.5 text-[11px] text-zinc-300 leading-4">
                {result.spec.instructions.map((x, i) => <li key={i}>{x}</li>)}
              </ol>
            </div>
          )}
          <div className="max-h-48 overflow-auto as-scroll space-y-0.5">
            {result.spec.segments.map((s, k) => {
              const seg = result.analysis.segments[k]
              return (
                <div key={k} className="text-[11px] text-zinc-300 flex gap-1.5">
                  <span className="text-zinc-500 as-mono w-10 shrink-0">{seg.start.toFixed(2)}</span>
                  <span className="min-w-0">
                  <span className="block truncate"><b className="text-zinc-200">{s.role}</b> · {s.slotHint}{s.camera.type !== 'none' ? ` · ${s.camera.type}` : ''}{s.shake > 0.05 ? ' · shake' : ''}{s.velocity.preset !== 'none' ? ` · ${s.velocity.preset}` : ''}{s.flashIn ? ' · flash' : ''}{s.effects.length ? ` · ${s.effects.map(e => e.type).join(', ')}` : ''}</span>
                  {result.analysis.motion?.[k] && <span className="block text-[10px] text-emerald-300/80">{describeMotion(result.analysis.motion[k]!, seg.motion)}</span>}
                  </span>
                </div>
              )
            })}
          </div>
          {directBox(() => void direct(result.spec, result.analysis, result.ref))}
          <button className="gbtn w-full py-1.5 flex items-center justify-center gap-1.5" onClick={() => void create(result.spec, result.analysis, result.ref)}><Film size={14} /> Create template project (slots)</button>
        </div>
      )}

      {/* ---- 3. fill */}
      {slots.length > 0 && (
        <div className="space-y-1.5 border-t border-[#333] pt-3">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">2 · Your clips</div>
          <div className="text-zinc-400">{slots.length} slots in this project · {filled} filled · {userClips.length} clip{userClips.length === 1 ? '' : 's'} imported</div>
          <button className="gbtn w-full py-1.5 flex items-center justify-center gap-1.5" onClick={importClips}><Upload size={13} /> Import my clips…</button>
          <button className="gbtn gbtn-accent w-full py-2 flex items-center justify-center gap-1.5 font-semibold" disabled={!userClips.length} onClick={() => fill(false)}><Wand2 size={14} /> Fill slots with my clips</button>
          <div className="flex gap-1.5">
            <button className="gbtn flex-1 py-1.5 flex items-center justify-center gap-1" disabled={!userClips.length} onClick={() => fill(true)}><Shuffle size={13} /> Shuffle</button>
            <button className="gbtn flex-1 py-1.5 flex items-center justify-center gap-1" disabled={!filled} onClick={clear}><Eraser size={13} /> Clear</button>
          </div>
          <div className="text-[10px] text-zinc-500 leading-4">Each slot keeps the template’s zooms, shakes, effects and speed ramp. To place a specific clip, select the slot in the timeline and swap it like any layer.</div>
        </div>
      )}

      {/* ---- library */}
      {lib.length > 0 && (
        <div className="space-y-1 border-t border-[#333] pt-3">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">My templates</div>
          {lib.map(t => (
            <div key={t.id} className="flex items-center gap-1.5 rounded-md glass-soft px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <div className="text-zinc-200 truncate">{t.spec.name}</div>
                <div className="text-[10px] text-zinc-500 truncate">{t.spec.segments.length} slots · {t.ref.name}</div>
              </div>
              <button className="gbtn gbtn-accent h-7 px-2 text-[11px]" title="Reemplazo directo con tus clips importados" onClick={() => void direct(t.spec, t.analysis, t.ref)}>Directo</button>
              <button className="gbtn h-7 px-2 text-[11px]" title="Create a project from this template" onClick={() => void create(t.spec, t.analysis, t.ref)}>Use</button>
              <button className="p-1 text-zinc-500 hover:text-red-400" title="Delete" onClick={() => { deleteTemplate(t.id); setLib(listTemplates()) }}><Trash2 size={12} /></button>
            </div>
          ))}
        </div>
      )}
      <p className="text-[10px] text-zinc-600 leading-4">The edit is measured on your device; only small frames (256 px) and the measurements are sent to the AI. Each template counts toward your monthly Pro quota.</p>
    </div>
  )
}
