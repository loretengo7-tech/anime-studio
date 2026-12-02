'use client'
import { createPortal } from 'react-dom'
/** After Effects-style right-click menu for layers (and "New ▸" on empty timeline space). */
import { useEditorStore } from '@/lib/store/editorStore'
import { playbackEngine } from '@/lib/engine/playback'
import { t as tr } from '@/lib/i18n'
import { SHAKE_PRESETS, applyShakePreset, type ShakePreset } from '@/lib/engine/shakes'
import {
  newLayer, duplicateSelectedLayers, splitSelected, deleteSelectedLayers, precomposeSelected, patchClip,
  copySelection, pasteClipboard, moveLayer, openComp, type NewLayerKind,
} from './aeActions'

type Item = { label: string; sc?: string; on?: boolean; off?: boolean; run: () => void } | 'sep' | { head: string }

export function LayerContextMenu({ x, y, clipId, onClose }: { x: number; y: number; clipId: string | null; onClose: () => void }) {
  const st = useEditorStore.getState()
  const clip = clipId ? st.doc.clips.find(c => c.id === clipId) ?? null : null
  const toast = st.toast
  const NEW: [NewLayerKind, string][] = [['text', 'Text'], ['solid', 'Solid…'], ['shape', 'Shape Layer'], ['null', 'Null Object'], ['camera', 'Camera…'], ['scene3d', '3D Scene'], ['adjustment', 'Adjustment Layer']]
  const items: Item[] = []
  items.push({ head: tr('New') })
  for (const [k, l] of NEW) items.push({ label: tr(l), run: () => newLayer(k) })
  if (clip) {
    const visual = clip.kind !== 'audio'
    items.push('sep',
      { label: tr('Copy'), sc: 'Ctrl+C', run: () => { const m = copySelection(); if (m) toast({ kind: 'info', title: m }) } },
      { label: tr('Paste'), sc: 'Ctrl+V', run: () => { const m = pasteClipboard(); if (m) toast({ kind: 'info', title: m }) } },
      { label: tr('Duplicate'), sc: 'Ctrl+D', run: duplicateSelectedLayers },
      { label: tr('Split Layer'), sc: 'Ctrl+Shift+D', run: splitSelected },
      { label: tr('Rename'), sc: 'Enter', run: () => { const n = window.prompt(tr('Rename'), clip.name); if (n?.trim()) patchClip(clip.id, c => { c.name = n.trim().slice(0, 80) }) } },
      { label: tr('Pre-compose…'), sc: 'Ctrl+Shift+C', run: () => { precomposeSelected() } },
      ...(clip.kind === 'precomp' ? [{ label: tr('Open Pre-comp'), run: () => openComp((clip as { precompId: string }).precompId) }] : []),
      'sep',
      { label: tr('Effect Controls'), sc: 'F3', run: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', code: 'F3', bubbles: true })) },
      { label: tr('Remove All') + ' (' + tr('Effect') + ')', off: !clip.effects.length, run: () => patchClip(clip.id, c => { c.effects = [] }) },
      ...(visual ? (Object.entries(SHAKE_PRESETS) as [ShakePreset, { label: string }][]).map(([k, p]) => ({
        label: `${tr('Shake')} ▸ ${p.label}`, run: () => { let ok = true; st.mutate(d => { const c = d.clips.find(z => z.id === clip.id); if (c) ok = applyShakePreset(d, c, k, playbackEngine.currentTime).ok }); if (!ok) toast({ kind: 'error', title: 'No beats inside this layer' }) },
      })) : []),
      'sep',
      ...(visual ? [
        { label: tr('Motion Blur'), on: !!clip.motionBlur, run: () => patchClip(clip.id, c => { c.motionBlur = !c.motionBlur }) },
        { label: tr('3D Layer'), on: !!clip.threeD, run: () => patchClip(clip.id, c => { c.threeD = !c.threeD }) },
      ] : []),
      { label: tr('Lock'), on: !!clip.locked, run: () => patchClip(clip.id, c => { c.locked = !c.locked }) },
      { label: 'Time-Reverse Layer', on: !!clip.reverse, run: () => patchClip(clip.id, c => { c.reverse = !c.reverse }) },
      'sep',
      { label: 'Bring Layer to Front', sc: 'Ctrl+Shift+]', run: () => moveLayer(clip.id, -Infinity) },
      { label: 'Send Layer to Back', sc: 'Ctrl+Shift+[', run: () => moveLayer(clip.id, Infinity) },
      'sep',
      { label: tr('Delete'), sc: 'Del', run: deleteSelectedLayers },
    )
  }
  return createPortal(
    <>
      <div className="fixed inset-0 z-[300]" onPointerDown={onClose} onContextMenu={e => { e.preventDefault(); onClose() }} />
      <div className="ae-menu z-[301] max-h-[80vh] overflow-auto as-scroll" style={{ position: 'fixed', zIndex: 301, left: Math.min(x, window.innerWidth - 260), minWidth: 240, ...(y > window.innerHeight / 2 ? { bottom: Math.max(8, window.innerHeight - y) } : { top: y }) }}>
        {items.map((it, i) => it === 'sep' ? <div key={i} className="ae-menu-sep" />
          : 'head' in it ? <div key={i} className="px-[26px] pt-1 pb-0.5 text-[10px] uppercase tracking-wider text-zinc-500">{it.head}</div>
          : <button key={i} className="ae-menu-item" data-disabled={it.off ? '1' : '0'} onPointerDown={e => { e.stopPropagation(); e.preventDefault(); if (e.button !== 0 || it.off) return; const run = it.run; onClose(); setTimeout(() => { try { run() } catch (err) { console.error(err) } }, 0) }}>
              <span>{it.on ? '✓ ' : ''}{it.label}</span>{it.sc && <span className="ae-sc">{it.sc}</span>}
            </button>)}
      </div>
    </>,
    document.body,
  )
}
