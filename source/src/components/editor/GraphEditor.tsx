'use client'
/**
 * ANIME STUDIO — Graph Editor
 * Canvas curve editor: value vs time for any animated property, draggable
 * keyframes, editable bezier interpolation handles, easing presets.
 */
import { NumberInput } from './ui-bits'
import { useEffect, useRef, useState, useMemo } from 'react'
import type { Clip, Keyframe, EasingName } from '@/lib/engine/types'
import { uid } from '@/lib/engine/types'
import { useEditorStore } from '@/lib/store/editorStore'
import { evalKeyframeTrack } from '@/lib/engine/keyframes'
import { cubicBezierY } from '@/lib/engine/keyframes'
import { playbackEngine } from '@/lib/engine/playback'
import { EFFECT_MAP } from '@/lib/engine/effects'

const PROPS = ['remap', 'x', 'y', 'scale', 'rotation', 'opacity', 'anchorX', 'anchorY', 'volume']
const COLORS: Record<string, string> = {
  x: '#f59e0b', y: '#10b981', scale: '#38bdf8', rotation: '#a78bfa',
  remap: '#ff5fa2', opacity: '#f472b6', anchorX: '#94a3b8', anchorY: '#94a3b8', volume: '#34d399',
}
const EASINGS: EasingName[] = ['linear', 'hold', 'easeIn', 'easeOut', 'easeInOut', 'expoInOut', 'easeOutBack', 'easeInOutBack', 'easeOutElastic', 'easeOutBounce', 'expoOut', 'circOut', 'bezier']

// Effect params (e.g. Twixtor Speed %) are addressed as "fx:<effectId>:<param>"
function getKfs(c: Clip | undefined | null, prop: string): Keyframe[] | undefined {
  if (!c) return undefined
  if (prop.startsWith('fx:')) { const [, fxId, param] = prop.split(':'); return c.effects.find(e => e.id === fxId)?.paramKeyframes?.[param] }
  return c.keyframes.find(k => k.property === prop)?.keyframes
}
function ensureKfs(c: Clip, prop: string): Keyframe[] {
  if (prop.startsWith('fx:')) {
    const [, fxId, param] = prop.split(':'); const fx = c.effects.find(e => e.id === fxId)!
    fx.paramKeyframes = fx.paramKeyframes ?? {}; return (fx.paramKeyframes[param] = fx.paramKeyframes[param] ?? [])
  }
  let tr = c.keyframes.find(k => k.property === prop)
  if (!tr) { tr = { property: prop, keyframes: [] }; c.keyframes.push(tr) }
  return tr.keyframes
}
const asTrack = (prop: string, kfs: Keyframe[] | undefined) => (kfs ? { property: prop, keyframes: kfs } : undefined)
function propLabel(c: Clip | null, prop: string): string {
  if (prop === 'remap') return 'Time Remap'
  if (!prop.startsWith('fx:') || !c) return prop
  const [, fxId, param] = prop.split(':'); const fx = c.effects.find(e => e.id === fxId)
  const def = fx ? EFFECT_MAP[fx.type] : undefined
  return `${fx?.displayName ?? def?.name ?? fx?.type ?? 'fx'} · ${def?.params.find(p => p.key === param)?.label ?? param}`
}

type Hit =
  | { kind: 'kf'; kfId: string; prop: string }
  | { kind: 'handle'; kfId: string; prop: string; idx: 0 | 1 }
  | null

export function GraphEditor() {
  const doc = useEditorStore(s => s.doc)
  const selectedClipId = useEditorStore(s => s.selectedClipId)
  const selectedKeyframeId = useEditorStore(s => s.selectedKeyframeId)
  const selectKeyframe = useEditorStore(s => s.selectKeyframe)
  const mutate = useEditorStore(s => s.mutate)
  const clip = doc.clips.find(c => c.id === selectedClipId) ?? null

  const animatedProps = useMemo(() => {
    if (!clip) return []
    const out: string[] = []
    for (const t of clip.keyframes) {
      if (t.keyframes.length > 0 && PROPS.includes(t.property)) out.push(t.property)
    }
    // animated effect params — Twixtor Speed % first (its speed graph is what slow-mo edits live on)
    const fxp: string[] = []
    for (const fx of clip.effects) for (const [k, kfs] of Object.entries(fx.paramKeyframes ?? {})) if (kfs.length > 0) fxp.push(`fx:${fx.id}:${k}`)
    fxp.sort((a, b) => (b.endsWith(':speed') ? 1 : 0) - (a.endsWith(':speed') ? 1 : 0))
    out.unshift(...fxp)
    return out
  }, [clip])
  const [propPref, setProp] = useState<string>('scale')
  const prop = animatedProps.includes(propPref) ? propPref : (animatedProps[0] ?? 'scale')
  const isFx = prop.startsWith('fx:')

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ kind: 'kf' | 'handle'; kfId: string; idx?: 0 | 1; startX: number; startY: number; origTime: number; origVal: number; origHandles?: Keyframe['handles'] } | null>(null)

  const view = useMemo(() => {
    const kfs = getKfs(clip, prop) ?? []
    let tMin = 0, tMax = clip?.duration ?? 1
    let vMin = 0, vMax = 1
    if (kfs.length > 0) {
      const vals = kfs.map(k => k.value)
      vMin = Math.min(...vals)
      vMax = Math.max(...vals)
      if (vMax - vMin < 1e-6) { vMin -= 1; vMax += 1 }
      const pad = (vMax - vMin) * 0.15
      vMin -= pad; vMax += pad
    } else {
      vMax = 1; vMin = 0
    }
    return { tMin, tMax, vMin, vMax, kfs }
  }, [clip, prop])

  // while dragging, the value range is FROZEN (it used to re-fit every move → the key ran away from the mouse)
  const frozen = useRef<typeof view | null>(null)
  const toPx = (t: number, v: number, w: number, h: number) => { const V = frozen.current ?? view; return {
    x: 44 + ((t - V.tMin) / Math.max(1e-6, V.tMax - V.tMin)) * (w - 56),
    y: h - 28 - ((v - V.vMin) / Math.max(1e-6, V.vMax - V.vMin)) * (h - 44),
  } }
  const fromPx = (x: number, y: number, w: number, h: number) => { const V = frozen.current ?? view; return {
    t: V.tMin + ((x - 44) / Math.max(1, w - 56)) * (V.tMax - V.tMin),
    v: V.vMin + ((h - 28 - y) / Math.max(1, h - 44)) * (V.vMax - V.vMin),
  } }

  useEffect(() => {
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap || !clip) return
    const w = canvas.width = wrap.clientWidth
    const h = canvas.height = Math.max(220, wrap.clientHeight)
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.fillStyle = '#0c0c0e'
    ctx.fillRect(0, 0, w, h)
    // grid
    ctx.strokeStyle = 'rgba(255,255,255,0.06)'
    ctx.lineWidth = 1
    for (let i = 0; i <= 4; i++) {
      const y = 16 + (i / 4) * (h - 44)
      ctx.beginPath(); ctx.moveTo(44, y); ctx.lineTo(w - 12, y); ctx.stroke()
    }
    for (let i = 0; i <= 6; i++) {
      const x = 44 + (i / 6) * (w - 56)
      ctx.beginPath(); ctx.moveTo(x, 16); ctx.lineTo(x, h - 28); ctx.stroke()
    }
    // axis labels
    ctx.fillStyle = '#71717a'
    ctx.font = '9px ui-monospace'
    ctx.fillText(view.vMax.toFixed(1), 6, 20)
    ctx.fillText(view.vMin.toFixed(1), 6, h - 30)
    ctx.fillText('0', 44, h - 14)
    ctx.fillText(`${view.tMax.toFixed(1)}s`, w - 44, h - 14)

    const kfs = getKfs(clip, prop) ?? []
    const track = asTrack(prop, kfs)
    const color = isFx ? '#ff5fa2' : (COLORS[prop] ?? '#f59e0b')

    // curve
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.beginPath()
    const N = 160
    for (let i = 0; i <= N; i++) {
      const t = view.tMin + (i / N) * (view.tMax - view.tMin)
      const v = evalKeyframeTrack(track, t, kfs.length === 1 ? kfs[0].value : undefined)
      if (v === undefined) continue
      const p = toPx(t, v, w, h)
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y)
    }
    ctx.stroke()

    // bezier handles for bezier segments
    for (let i = 0; i < kfs.length - 1; i++) {
      const a = kfs[i]
      if (a.easing !== 'bezier' || !a.handles) continue
      const [h1, h2] = a.handles
      const pA = toPx(a.time, a.value, w, h)
      const pH1 = toPx(a.time + h1.x * Math.max(1e-3, kfs[i + 1].time - a.time), a.value + h1.y * (kfs[i + 1].value - a.value), w, h)
      const pH2 = toPx(a.time + h2.x * Math.max(1e-3, kfs[i + 1].time - a.time), a.value + h2.y * (kfs[i + 1].value - a.value), w, h)
      ctx.strokeStyle = 'rgba(255,255,255,0.35)'
      ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(pA.x, pA.y); ctx.lineTo(pH1.x, pH1.y); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(pH1.x, pH1.y); ctx.lineTo(pH2.x, pH2.y); ctx.stroke()
      for (const p of [pH1, pH2]) {
        ctx.fillStyle = '#fff'
        ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI * 2); ctx.fill()
      }
    }

    // keyframes
    for (const kf of kfs) {
      const p = toPx(kf.time, kf.value, w, h)
      const selected = kf.id === selectedKeyframeId
      ctx.save()
      ctx.translate(p.x, p.y)
      ctx.rotate(Math.PI / 4)
      ctx.fillStyle = selected ? '#fff' : color
      ctx.strokeStyle = '#18181b'
      ctx.lineWidth = 1.5
      ctx.fillRect(-5, -5, 10, 10)
      ctx.strokeRect(-5, -5, 10, 10)
      ctx.restore()
    }

    // playhead
    const playT = playbackEngine.currentTime - (clip?.start ?? 0)
    if (playT >= view.tMin && playT <= view.tMax) {
      const p = toPx(playT, view.vMin, w, h)
      ctx.strokeStyle = 'rgba(245,158,11,0.7)'
      ctx.beginPath(); ctx.moveTo(p.x, 12); ctx.lineTo(p.x, h - 24); ctx.stroke()
    }
  }, [clip, prop, view, selectedKeyframeId, doc])

  const hitTest = (x: number, y: number, w: number, h: number): Hit => {
    const track = asTrack(prop, getKfs(clip, prop))
    if (!track) return null
    for (const kf of track.keyframes) {
      const p = toPx(kf.time, kf.value, w, h)
      if (Math.hypot(p.x - x, p.y - y) < 11) return { kind: 'kf', kfId: kf.id, prop }
    }
    // handles
    for (let i = 0; i < track.keyframes.length - 1; i++) {
      const kf = track.keyframes[i]
      if (kf.easing !== 'bezier' || !kf.handles) continue
      const next = track.keyframes[i + 1]
      const [h1, h2] = kf.handles
      const pts = [h1, h2]
      for (let idx = 0; idx < 2; idx++) {
        const hp = toPx(kf.time + pts[idx].x * Math.max(1e-3, next.time - kf.time), kf.value + pts[idx].y * (next.value - kf.value), w, h)
        if (Math.hypot(hp.x - x, hp.y - y) < 9) return { kind: 'handle', kfId: kf.id, prop, idx: idx as 0 | 1 }
      }
    }
    return null
  }

  const onPointerDown = (e: React.PointerEvent) => {
    const canvas = canvasRef.current
    if (!canvas || !clip) return
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left, y = e.clientY - rect.top
    const hit = hitTest(x, y, canvas.width, canvas.height)
    if (hit?.kind === 'kf') {
      selectKeyframe(hit.kfId)
      const kf = getKfs(clip, prop)?.find(k => k.id === hit.kfId)
      if (kf) { dragRef.current = { kind: 'kf', kfId: kf.id, startX: x, startY: y, origTime: kf.time, origVal: kf.value }; frozen.current = view }
      canvas.setPointerCapture(e.pointerId)
    } else if (hit?.kind === 'handle') {
      const kf = getKfs(clip, prop)?.find(k => k.id === hit.kfId)
      if (kf?.handles) {
        frozen.current = view
        dragRef.current = { kind: 'handle', kfId: kf.id, idx: hit.idx, startX: x, startY: y, origTime: kf.time, origVal: kf.value, origHandles: JSON.parse(JSON.stringify(kf.handles)) }
        canvas.setPointerCapture(e.pointerId)
      }
    }
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current
    const canvas = canvasRef.current
    if (!drag || !canvas || !clip) return
    const rect = canvas.getBoundingClientRect()
    const x = e.clientX - rect.left, y = e.clientY - rect.top
    if (drag.kind === 'kf' && Math.hypot(x - drag.startX, y - drag.startY) < 3) return
    const { t, v } = fromPx(x, y, canvas.width, canvas.height)
    mutate(d => {
      const c = d.clips.find(c => c.id === clip.id)
      const kl = getKfs(c, prop)
      const kf = kl?.find(k => k.id === drag.kfId)
      if (!kf) return
      if (drag.kind === 'kf') {
        // AE: Shift = only the value (time locked), Ctrl/Alt = only the time
        kf.time = e.shiftKey ? drag.origTime : Math.max(0, Math.min(clip.duration, t))
        kf.value = e.ctrlKey || e.altKey ? drag.origVal : v
        kl!.sort((a, b) => a.time - b.time)
      } else if (drag.kind === 'handle' && kf.easing === 'bezier' && kf.handles && drag.origHandles) {
        const idx = drag.idx!
        kf.handles[idx] = {
          x: Math.max(0.02, Math.min(0.98, drag.origHandles[idx].x + (x - drag.startX) / (canvas.width - 56))),
          y: Math.max(-1.2, Math.min(2.2, drag.origHandles[idx].y + (drag.startY - y) / (canvas.height - 44))),
        }
      }
    }, `~graph:${drag.kfId}`)
  }

  const onPointerUp = () => { dragRef.current = null; frozen.current = null }
  const setSelKf = (patch: { time?: number; value?: number }) => mutate(d => {
    const c = d.clips.find(c => c.id === clip?.id)
    const kl = getKfs(c, prop)
    const kf = kl?.find(k => k.id === selectedKeyframeId)
    if (!kf || !kl) return
    if (patch.time !== undefined) kf.time = Math.max(0, Math.min(clip!.duration, patch.time))
    if (patch.value !== undefined) kf.value = patch.value
    kl.sort((a, b) => a.time - b.time)
  }, `~graphval:${selectedKeyframeId}`)

  const selKf = getKfs(clip, prop)?.find(k => k.id === selectedKeyframeId)
  const nextKf = selKf && clip ? getKfs(clip, prop)?.filter(k => k.time > selKf.time)[0] : null

  const setEasing = (easing: EasingName) => {
    if (!selKf) return
    // every selected keyframe (multi-selection), not just the last one clicked
    const st = useEditorStore.getState()
    const ids = new Set(st.selectedKeyframeIds.length ? st.selectedKeyframeIds : [selKf.id])
    mutate(d => {
      const all = (c: Clip) => [...c.keyframes.flatMap(tr => tr.keyframes), ...c.effects.flatMap(fx => Object.values(fx.paramKeyframes ?? {}).flat())]
      for (const c of d.clips) for (const kf of all(c)) {
        if (!ids.has(kf.id)) continue
        kf.easing = easing
        if (easing === 'bezier' && !kf.handles) kf.handles = [{ x: 0.33, y: 0.33 }, { x: 0.67, y: 0.67 }]
      }
    })
  }

  const addKeyframeHere = () => {
    if (!clip) return
    const t = Math.max(0, Math.min(clip.duration, playbackEngine.currentTime - clip.start))
    const v = evalKeyframeTrack(asTrack(prop, getKfs(clip, prop)), t, 0) ?? 0
    mutate(d => {
      const c = d.clips.find(c => c.id === clip.id)
      if (!c) return
      const kl = ensureKfs(c, prop)
      const id = uid('kf')
      kl.push({ id, time: t, value: v, easing: 'easeInOut' })
      kl.sort((a, b) => a.time - b.time)
      selectKeyframe(id)
    })
  }

  if (!clip) {
    return <div className="p-4 text-xs text-zinc-500">Select a clip, then keyframe a property (diamond buttons in the Inspector) to edit its curve here.</div>
  }
  if (animatedProps.length === 0) {
    return <div className="p-4 text-xs text-zinc-500">No animated properties yet. Use the diamond buttons next to transform sliders in the Inspector, or let the AI generate keyframes.</div>
  }

  return (
    <div className="p-3">
      <div className="flex gap-1.5 mb-2 overflow-x-auto as-scroll pb-1">
        {animatedProps.map(p => (
          <button
            key={p}
            className={`text-[11px] px-2.5 py-1 rounded-full border shrink-0 ${p === prop ? 'text-black' : 'text-zinc-300'}`}
            style={{ background: p === prop ? (p.startsWith('fx:') ? '#ff5fa2' : COLORS[p] ?? '#f59e0b') : 'transparent', borderColor: p.startsWith('fx:') ? '#ff5fa2' : COLORS[p] ?? '#f59e0b' }}
            onClick={() => setProp(p)}
          >
            {propLabel(clip, p)}
          </button>
        ))}
        <button className="text-[11px] px-2.5 py-1 rounded-full border border-zinc-600 text-zinc-300 shrink-0" onClick={addKeyframeHere}>+ keyframe @ playhead</button>
      </div>

      <div ref={wrapRef} className="rounded-lg overflow-hidden border border-white/8">
        <canvas
          ref={canvasRef}
          className="w-full touch-none"
          style={{ height: 240 }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
      </div>

      {selKf && (
        <div className="mt-2 flex items-center gap-1.5 flex-wrap">
          <span className="text-[10px] text-zinc-400">Tiempo</span>
          <NumberInput value={selKf.time} min={0} max={clip.duration} step={0.01} unit="s" onChange={v => setSelKf({ time: v })} />
          <span className="text-[10px] text-zinc-400">Valor</span>
          <NumberInput value={selKf.value} min={-1e6} max={1e6} step={Math.abs(selKf.value) >= 10 ? 1 : 0.01} onChange={v => setSelKf({ value: v })} />
          {nextKf && <span className="text-[10px] text-zinc-500 as-mono">→ {nextKf.time.toFixed(2)}s</span>}
          {EASINGS.map(e => (
            <button
              key={e}
              className={`text-[10px] px-2 py-0.5 rounded border ${selKf.easing === e ? 'bg-amber-500 text-black border-amber-500' : 'text-zinc-400 border-white/12'}`}
              onClick={() => setEasing(e)}
            >
              {e === 'bezier' ? '✦ bezier' : e}
            </button>
          ))}
          <button className="text-[10px] px-2 py-0.5 rounded border border-red-500/50 text-red-400" onClick={() => {
            mutate(d => {
              const c = d.clips.find(c => c!.id === clip.id)
              const kl = getKfs(c, prop)
              if (kl) { const i = kl.findIndex(k => k.id === selKf.id); if (i >= 0) kl.splice(i, 1) }
            })
            selectKeyframe(null)
          }}>delete</button>
        </div>
      )}
      <p className="text-[10px] text-zinc-600 mt-2">Arrastrá los rombos para cambiar tiempo y valor (Shift = solo valor, Ctrl = solo tiempo) o escribí el valor exacto arriba. Select a diamond to set easing; with ✦ bezier, drag the white handles to shape acceleration.</p>
    </div>
  )
}
