'use client'
/**
 * ANIME STUDIO — 3D Scene layer inspector (Element-3D-style): objects, materials,
 * replicator, lights, environment, camera and render settings. Every slider has a
 * keyframe diamond (channels "o:<id>:x", "l:<id>:intensity", "cam:fov", "post:bloom").
 */
import { useEffect, useState } from 'react'
import type { Scene3DClip, Scene3DObject, Scene3DLight, Scene3DMaterial, Scene3DSettings } from '@/lib/engine/types'
import { uid, makeScene3DObject } from '@/lib/engine/types'
import { useEditorStore } from '@/lib/store/editorStore'
import { playbackEngine } from '@/lib/engine/playback'
import { evalKeyframeTrack } from '@/lib/engine/keyframes'
import { saveModelFile, listModels } from '@/lib/engine/modelLibrary'
import { SectionTitle, SliderRow, Row } from './ui-bits'

const KINDS: Scene3DObject['kind'][] = ['text', 'box', 'sphere', 'torus', 'ring', 'cylinder', 'cone', 'plane', 'knot', 'icosa']
const MATS: Scene3DMaterial[] = ['standard', 'matte', 'metal', 'chrome', 'gold', 'glass', 'toon', 'emissive', 'wire']
const ENVS = ['studio', 'sunset', 'night', 'neon', 'anime', 'none'] as const
const PASSES = ['Beauty', 'Depth', 'Alpha Matte', 'Normals']

export function Scene3DPanel({ clip }: { clip: Scene3DClip }) {
  const mutate = useEditorStore(s => s.mutate)
  const [sel, setSel] = useState<string | null>(clip.scene.objects[0]?.id ?? null)
  const [msg, setMsg] = useState('')
  const [models, setModels] = useState<{ id: string; name: string }[]>([])
  useEffect(() => { void listModels().then(setModels) }, [])
  const S = clip.scene
  const obj = S.objects.find(o => o.id === sel) ?? S.objects[0] ?? null
  const lt = () => Math.max(0, Math.min(clip.duration, playbackEngine.currentTime - clip.start))

  const edit = (fn: (s: Scene3DSettings) => void) => mutate(d => { const c = d.clips.find(c => c.id === clip.id); if (c && c.kind === 'scene3d') fn(c.scene) })
  const editObj = (fn: (o: Scene3DObject) => void) => obj && edit(s => { const o = s.objects.find(x => x.id === obj.id); if (o) fn(o) })

  // value + keyframe helpers: if the channel is animated, writing sets a key at the CTI
  const trackOf = (key: string) => clip.keyframes.find(k => k.property === key)
  const val = (key: string, base: number) => { const tr = trackOf(key); return tr?.keyframes.length ? (evalKeyframeTrack(tr, lt(), base) ?? base) : base }
  const setVal = (key: string, v: number, writeBase: () => void) => {
    const tr = trackOf(key)
    if (!tr?.keyframes.length) return writeBase()
    mutate(d => {
      const c = d.clips.find(c => c.id === clip.id); const t = c?.keyframes.find(k => k.property === key)
      if (!t) return
      const at = lt(), ex = t.keyframes.find(k => Math.abs(k.time - at) < 1 / 120)
      if (ex) ex.value = v; else { t.keyframes.push({ id: uid('kf'), time: at, value: v, easing: 'easeInOut' }); t.keyframes.sort((a, b) => a.time - b.time) }
    })
  }
  const toggleKey = (key: string, cur: number) => mutate(d => {
    const c = d.clips.find(c => c.id === clip.id); if (!c) return
    let t = c.keyframes.find(k => k.property === key)
    if (!t) { t = { property: key, keyframes: [] }; c.keyframes.push(t) }
    const at = lt(), ex = t.keyframes.findIndex(k => Math.abs(k.time - at) < 1 / 120)
    if (ex >= 0) t.keyframes.splice(ex, 1); else { t.keyframes.push({ id: uid('kf'), time: at, value: cur, easing: 'easeInOut' }); t.keyframes.sort((a, b) => a.time - b.time) }
    if (!t.keyframes.length) c.keyframes = c.keyframes.filter(k => k.property !== key)
  })
  const K = (label: string, key: string, base: number, min: number, max: number, step: number, write: (v: number) => void, unit?: string) => {
    const v = val(key, base)
    return <SliderRow key={key} label={label} value={v} min={min} max={max} step={step} unit={unit} keyframed={!!trackOf(key)?.keyframes.length}
      onKeyframe={() => toggleKey(key, v)} onChange={x => setVal(key, x, () => write(x))} />
  }

  const addObj = (kind: Scene3DObject['kind'], over: Partial<Scene3DObject> = {}) => {
    const o = makeScene3DObject(kind, over)
    edit(s => { s.objects.push(o) }); setSel(o.id)
  }
  const importModel = () => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.glb,.gltf,.obj'
    inp.onchange = async () => {
      const f = inp.files?.[0]; if (!f) return
      try { setMsg('Importando…'); const m = await saveModelFile(f); setModels(await listModels()); addObj('model', { modelId: m.id, name: m.name.replace(/\.[^.]+$/, ''), size: 500 }); setMsg('') }
      catch (e) { setMsg(e instanceof Error ? e.message : String(e)) }
    }
    inp.click()
  }
  const sel_ = 'ginput !py-0.5 !text-[11px] flex-1'

  return (
    <div>
      <SectionTitle>3D Scene · Objects</SectionTitle>
      <div className="flex flex-wrap gap-1 mb-2">
        {KINDS.map(k => <button key={k} className="text-[10px] px-1.5 py-0.5 rounded border border-white/15 text-zinc-300 hover:bg-white/10" onClick={() => addObj(k)}>+ {k}</button>)}
        <button className="text-[10px] px-1.5 py-0.5 rounded text-white" style={{ background: 'var(--ae-accent)' }} onClick={importModel}>+ Modelo (.glb/.obj)</button>
      </div>
      {models.length > 0 && (
        <Row label="Library">
          <select className={sel_} value="" onChange={e => { const m = models.find(x => x.id === e.target.value); if (m) addObj('model', { modelId: m.id, name: m.name.replace(/\.[^.]+$/, ''), size: 500 }) }}>
            <option value="">Agregar modelo guardado…</option>
            {models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </Row>
      )}
      {msg && <div className="text-[10px] text-amber-400 mb-1">{msg}</div>}
      <div className="flex flex-col gap-0.5 mb-2">
        {S.objects.map(o => (
          <div key={o.id} className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] cursor-default ${o.id === obj?.id ? 'bg-white/10 text-white' : 'text-zinc-400 hover:bg-white/5'}`} onClick={() => setSel(o.id)}>
            <input type="checkbox" checked={o.visible !== false} onChange={e => edit(s => { const x = s.objects.find(y => y.id === o.id); if (x) x.visible = e.target.checked })} onClick={e => e.stopPropagation()} />
            <span className="flex-1 truncate">{o.name}</span>
            <button className="text-zinc-500 hover:text-white" title="Duplicate" onClick={e => { e.stopPropagation(); edit(s => { const c = JSON.parse(JSON.stringify(o)); c.id = uid('o3d'); c.name += ' copy'; c.x += 120; s.objects.push(c) }) }}>⧉</button>
            <button className="text-zinc-500 hover:text-red-400" title="Delete" onClick={e => { e.stopPropagation(); edit(s => { s.objects = s.objects.filter(y => y.id !== o.id) }) }}>✕</button>
          </div>
        ))}
      </div>

      {obj && (<>
        <SectionTitle>{obj.name}</SectionTitle>
        <Row label="Name"><input className={sel_} value={obj.name} onChange={e => editObj(o => { o.name = e.target.value })} /></Row>
        {obj.kind === 'text' && (<>
          <Row label="Text"><input className={sel_} value={obj.text ?? ''} onChange={e => editObj(o => { o.text = e.target.value })} /></Row>
          <Row label="Font"><select className={sel_} value={obj.font ?? 'helvetiker'} onChange={e => editObj(o => { o.font = e.target.value as Scene3DObject['font'] })}>{['helvetiker', 'optimer', 'gentilis'].map(f => <option key={f}>{f}</option>)}</select></Row>
          <SliderRow label="Extrusion" value={obj.extrude ?? 40} min={0} max={600} onChange={v => editObj(o => { o.extrude = v })} unit="px" />
          <SliderRow label="Bevel" value={obj.bevel ?? 0} min={0} max={40} step={0.5} onChange={v => editObj(o => { o.bevel = v })} unit="px" />
        </>)}
        <SliderRow label="Size" value={obj.size ?? 300} min={4} max={3000} onChange={v => editObj(o => { o.size = v })} unit="px" />
        {K('Position X', `o:${obj.id}:x`, obj.x, -5000, 5000, 1, v => editObj(o => { o.x = v }))}
        {K('Position Y', `o:${obj.id}:y`, obj.y, -5000, 5000, 1, v => editObj(o => { o.y = v }))}
        {K('Position Z', `o:${obj.id}:z`, obj.z, -10000, 5000, 1, v => editObj(o => { o.z = v }))}
        {K('Rotation X', `o:${obj.id}:rx`, obj.rx, -720, 720, 0.5, v => editObj(o => { o.rx = v }), '°')}
        {K('Rotation Y', `o:${obj.id}:ry`, obj.ry, -720, 720, 0.5, v => editObj(o => { o.ry = v }), '°')}
        {K('Rotation Z', `o:${obj.id}:rz`, obj.rz, -720, 720, 0.5, v => editObj(o => { o.rz = v }), '°')}
        {K('Scale', `o:${obj.id}:scale`, obj.scale, 0, 10, 0.01, v => editObj(o => { o.scale = v }))}
        <SliderRow label="Spin Y (°/s)" value={obj.spinY ?? 0} min={-720} max={720} onChange={v => editObj(o => { o.spinY = v })} />
        <SliderRow label="Spin X (°/s)" value={obj.spinX ?? 0} min={-720} max={720} onChange={v => editObj(o => { o.spinX = v })} />

        <SectionTitle>Material</SectionTitle>
        <Row label="Type"><select className={sel_} value={obj.material} onChange={e => editObj(o => { o.material = e.target.value as Scene3DMaterial })}>{MATS.map(m => <option key={m}>{m}</option>)}</select></Row>
        {obj.kind === 'model' && obj.material === 'standard' && <div className="text-[10px] text-zinc-500 mb-1">"standard" conserva las texturas originales del modelo.</div>}
        <Row label="Color"><input type="color" value={obj.color} onChange={e => editObj(o => { o.color = e.target.value })} className="w-8 h-6 bg-transparent" /></Row>
        {K('Metalness', `o:${obj.id}:metalness`, obj.metalness ?? 0.2, 0, 1, 0.01, v => editObj(o => { o.metalness = v }))}
        {K('Roughness', `o:${obj.id}:roughness`, obj.roughness ?? 0.4, 0, 1, 0.01, v => editObj(o => { o.roughness = v }))}
        {K('Glow (emissive)', `o:${obj.id}:emissiveIntensity`, obj.emissiveIntensity ?? 0, 0, 20, 0.05, v => editObj(o => { o.emissiveIntensity = v; if (!o.emissive || o.emissive === '#000000') o.emissive = o.color }))}
        {K('Opacity', `o:${obj.id}:opacity`, obj.opacity ?? 1, 0, 1, 0.01, v => editObj(o => { o.opacity = v }))}
        <SliderRow label="Toon Outline" value={obj.outline ?? 0} min={0} max={30} step={0.5} onChange={v => editObj(o => { o.outline = v })} unit="px" />
        <Row label="Outline Color"><input type="color" value={obj.outlineColor ?? '#000000'} onChange={e => editObj(o => { o.outlineColor = e.target.value })} className="w-8 h-6 bg-transparent" /></Row>
        <Row label="Shadows"><input type="checkbox" checked={obj.castShadow !== false} onChange={e => editObj(o => { o.castShadow = e.target.checked })} /></Row>

        <SectionTitle>Replicator</SectionTitle>
        <Row label="Mode"><select className={sel_} value={obj.replicate?.mode ?? 'none'} onChange={e => editObj(o => { o.replicate = { ...(o.replicate ?? { count: 8, radius: 500, spacing: 200 }), mode: e.target.value as NonNullable<Scene3DObject['replicate']>['mode'] } })}>{['none', 'ring', 'grid', 'spiral', 'line', 'sphere'].map(m => <option key={m}>{m}</option>)}</select></Row>
        {obj.replicate && obj.replicate.mode !== 'none' && (<>
          <SliderRow label="Count" value={obj.replicate.count} min={2} max={200} onChange={v => editObj(o => { o.replicate!.count = Math.round(v) })} />
          <SliderRow label="Radius" value={obj.replicate.radius} min={0} max={5000} onChange={v => editObj(o => { o.replicate!.radius = v })} unit="px" />
          <SliderRow label="Spacing" value={obj.replicate.spacing} min={0} max={3000} onChange={v => editObj(o => { o.replicate!.spacing = v })} unit="px" />
          <SliderRow label="Twist" value={obj.replicate.twist ?? 0} min={-180} max={180} onChange={v => editObj(o => { o.replicate!.twist = v })} unit="°" />
        </>)}
      </>)}

      <SectionTitle right={<button className="text-[10px] text-zinc-400" onClick={() => edit(s => { s.lights.push({ id: uid('l3d'), type: 'point', color: '#ffffff', intensity: 2, x: 0, y: 300, z: 600 }) })}>+ light</button>}>Lights</SectionTitle>
      {S.lights.map((l, i) => (
        <div key={l.id} className="mb-2 border-b border-white/5 pb-1">
          <Row label={`Light ${i + 1}`}>
            <select className={sel_} value={l.type} onChange={e => edit(s => { s.lights[i].type = e.target.value as Scene3DLight['type'] })}>{['ambient', 'directional', 'point', 'spot', 'rim'].map(t => <option key={t}>{t}</option>)}</select>
            <input type="color" value={l.color} onChange={e => edit(s => { s.lights[i].color = e.target.value })} className="w-7 h-6 bg-transparent" />
            <button className="text-zinc-500 hover:text-red-400 text-[11px]" onClick={() => edit(s => { s.lights.splice(i, 1) })}>✕</button>
          </Row>
          {K('Intensity', `l:${l.id}:intensity`, l.intensity, 0, 20, 0.05, v => edit(s => { s.lights[i].intensity = v }))}
          {l.type !== 'ambient' && (<>
            {K('X', `l:${l.id}:x`, l.x, -5000, 5000, 1, v => edit(s => { s.lights[i].x = v }))}
            {K('Y', `l:${l.id}:y`, l.y, -5000, 5000, 1, v => edit(s => { s.lights[i].y = v }))}
            {K('Z', `l:${l.id}:z`, l.z, -5000, 5000, 1, v => edit(s => { s.lights[i].z = v }))}
            {l.type !== 'rim' && <Row label="Shadows"><input type="checkbox" checked={!!l.shadows} onChange={e => edit(s => { s.lights[i].shadows = e.target.checked })} /></Row>}
          </>)}
        </div>
      ))}

      <SectionTitle>Environment</SectionTitle>
      <Row label="Reflections"><select className={sel_} value={S.env.preset} onChange={e => edit(s => { s.env.preset = e.target.value as Scene3DSettings['env']['preset'] })}>{ENVS.map(x => <option key={x}>{x}</option>)}</select></Row>
      <SliderRow label="Env Intensity" value={S.env.intensity} min={0} max={4} step={0.01} onChange={v => edit(s => { s.env.intensity = v })} />
      <Row label="Show Background"><input type="checkbox" checked={S.env.background} onChange={e => edit(s => { s.env.background = e.target.checked })} /></Row>

      <SectionTitle>Camera</SectionTitle>
      <Row label="Use Comp Camera"><input type="checkbox" checked={S.useCompCamera} onChange={e => edit(s => { s.useCompCamera = e.target.checked })} /><span className="text-[10px] text-zinc-500">la capa Camera de la comp manda</span></Row>
      {K('Cam X', 'cam:x', S.camera.x, -10000, 10000, 1, v => edit(s => { s.camera.x = v }))}
      {K('Cam Y', 'cam:y', S.camera.y, -10000, 10000, 1, v => edit(s => { s.camera.y = v }))}
      {K('Cam Z', 'cam:z', S.camera.z, -20000, 20000, 1, v => edit(s => { s.camera.z = v }))}
      {K('Target X', 'cam:tx', S.camera.tx, -10000, 10000, 1, v => edit(s => { s.camera.tx = v }))}
      {K('Target Y', 'cam:ty', S.camera.ty, -10000, 10000, 1, v => edit(s => { s.camera.ty = v }))}
      {K('FOV', 'cam:fov', S.camera.fov, 5, 140, 0.5, v => edit(s => { s.camera.fov = v }), '°')}
      {K('Orbit (°/s)', 'cam:orbit', S.camera.orbit, -360, 360, 0.5, v => edit(s => { s.camera.orbit = v }))}

      <SectionTitle>Render · Post</SectionTitle>
      <Row label="Output"><select className={sel_} value={S.post.pass} onChange={e => edit(s => { s.post.pass = Number(e.target.value) })}>{PASSES.map((p, i) => <option key={p} value={i}>{p}</option>)}</select></Row>
      {K('Exposure', 'post:exposure', S.post.exposure, 0, 4, 0.01, v => edit(s => { s.post.exposure = v }))}
      {K('Bloom', 'post:bloom', S.post.bloom, 0, 4, 0.01, v => edit(s => { s.post.bloom = v }))}
      {K('Bloom Threshold', 'post:bloomThreshold', S.post.bloomThreshold, 0, 1, 0.01, v => edit(s => { s.post.bloomThreshold = v }))}
      {K('Bloom Radius', 'post:bloomRadius', S.post.bloomRadius, 0, 1, 0.01, v => edit(s => { s.post.bloomRadius = v }))}
      {K('Depth of Field', 'post:dof', S.post.dof, 0, 1, 0.01, v => edit(s => { s.post.dof = v }))}
      {K('Focus Distance', 'post:focus', S.post.focus, 10, 20000, 1, v => edit(s => { s.post.focus = v }), 'px')}
      {K('Aperture', 'post:aperture', S.post.aperture, 0, 1, 0.001, v => edit(s => { s.post.aperture = v }))}
      {K('Ambient Occlusion', 'post:ao', S.post.ao, 0, 1, 0.01, v => edit(s => { s.post.ao = v }))}
      {K('Motion Trail', 'post:motionBlur', S.post.motionBlur, 0, 1, 0.01, v => edit(s => { s.post.motionBlur = v }))}
      {K('Chromatic Aberration', 'post:chroma', S.post.chroma, 0, 2, 0.01, v => edit(s => { s.post.chroma = v }))}
      {K('Grain', 'post:grain', S.post.grain, 0, 1, 0.01, v => edit(s => { s.post.grain = v }))}
      {K('Vignette', 'post:vignette', S.post.vignette, 0, 1, 0.01, v => edit(s => { s.post.vignette = v }))}
      {K('Saturation', 'post:saturation', S.post.saturation, 0, 2, 0.01, v => edit(s => { s.post.saturation = v }))}
      {K('Contrast', 'post:contrast', S.post.contrast, 0, 2, 0.01, v => edit(s => { s.post.contrast = v }))}
      {K('Toon Shading (cel)', 'post:toon', S.post.toon, 0, 1, 0.01, v => edit(s => { s.post.toon = v }))}
    </div>
  )
}
