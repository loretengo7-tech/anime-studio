/**
 * ANIME STUDIO — AI operations for 3D Scene layers: the assistant describes a
 * scene (objects, materials, lights, camera, post-processing, keyframes) and it
 * is built inside the 3D engine. Every value is sanitised / clamped here.
 */
import type { Scene3DSettings, Scene3DObject, Scene3DLight, Scene3DMaterial } from '@/lib/engine/types'
import { uid, makeScene3DObject, DEFAULT_SCENE_POST } from '@/lib/engine/types'

type Rec = Record<string, unknown>
const num = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined)
const str = (v: unknown, max = 200): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined)
const color = (v: unknown): string | undefined => (typeof v === 'string' && /^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v) ? v : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : undefined)

const KINDS = ['model', 'text', 'box', 'sphere', 'torus', 'cylinder', 'cone', 'plane', 'ring', 'knot', 'icosa'] as const
const MATS: readonly Scene3DMaterial[] = ['standard', 'matte', 'metal', 'chrome', 'gold', 'glass', 'toon', 'emissive', 'wire']
const LIGHTS = ['ambient', 'directional', 'point', 'spot', 'rim'] as const
const ENVS = ['none', 'studio', 'sunset', 'night', 'neon', 'anime'] as const
const REP = ['none', 'ring', 'grid', 'spiral', 'line', 'sphere'] as const

function setIf<T extends object, K extends keyof T>(o: T, k: K, v: T[K] | undefined) { if (v !== undefined) o[k] = v }

function patchObject(o: Scene3DObject, p: Rec) {
  setIf(o, 'name', str(p.name, 60))
  setIf(o, 'text', str(p.text, 80))
  setIf(o, 'font', oneOf(p.font, ['helvetiker', 'optimer', 'gentilis'] as const))
  setIf(o, 'modelId', str(p.modelId, 80))
  setIf(o, 'size', num(p.size, 1, 6000))
  setIf(o, 'extrude', num(p.extrude, 0, 2000))
  setIf(o, 'bevel', num(p.bevel, 0, 100))
  for (const k of ['x', 'y', 'z'] as const) setIf(o, k, num(p[k], -50000, 50000))
  for (const k of ['rx', 'ry', 'rz'] as const) setIf(o, k, num(p[k], -3600, 3600))
  for (const k of ['spinX', 'spinY', 'spinZ'] as const) setIf(o, k, num(p[k], -3600, 3600))
  setIf(o, 'scale', num(p.scale, 0, 100))
  setIf(o, 'material', oneOf(p.material, MATS))
  setIf(o, 'color', color(p.color))
  setIf(o, 'metalness', num(p.metalness, 0, 1))
  setIf(o, 'roughness', num(p.roughness, 0, 1))
  setIf(o, 'emissive', color(p.emissive))
  setIf(o, 'emissiveIntensity', num(p.emissiveIntensity, 0, 50))
  setIf(o, 'opacity', num(p.opacity, 0, 1))
  setIf(o, 'outline', num(p.outline, 0, 60))
  setIf(o, 'outlineColor', color(p.outlineColor))
  setIf(o, 'castShadow', bool(p.castShadow))
  setIf(o, 'playAnim', bool(p.playAnim))
  setIf(o, 'visible', bool(p.visible))
  if (p.replicate && typeof p.replicate === 'object') {
    const r = p.replicate as Rec
    const cur = o.replicate ?? { mode: 'none', count: 8, radius: 500, spacing: 200 }
    o.replicate = {
      mode: oneOf(r.mode, REP) ?? cur.mode, count: Math.round(num(r.count, 1, 400) ?? cur.count),
      radius: num(r.radius, 0, 50000) ?? cur.radius, spacing: num(r.spacing, 0, 50000) ?? cur.spacing, twist: num(r.twist, -360, 360) ?? cur.twist,
    }
  }
}

function patchLight(l: Scene3DLight, p: Rec) {
  setIf(l, 'type', oneOf(p.type, LIGHTS))
  setIf(l, 'color', color(p.color))
  setIf(l, 'intensity', num(p.intensity, 0, 100))
  for (const k of ['x', 'y', 'z'] as const) setIf(l, k, num(p[k], -50000, 50000))
  setIf(l, 'shadows', bool(p.shadows))
}

/**
 * Merge an AI scene description into `s`. Objects/lights are matched by "id"
 * (new ids are created); `replaceObjects` / `replaceLights` start from empty.
 */
export function applyScenePatch(s: Scene3DSettings, p: Rec, errors: string[]) {
  if (p.replaceObjects === true) s.objects = []
  if (Array.isArray(p.objects)) {
    for (const raw of p.objects.slice(0, 60)) {
      if (!raw || typeof raw !== 'object') continue
      const r = raw as Rec
      const id = str(r.id, 40)
      let o = id ? s.objects.find(x => x.id === id) : undefined
      if (!o) {
        const kind = oneOf(r.kind, KINDS) ?? 'box'
        if (kind === 'model' && !str(r.modelId)) { errors.push('scene3d: a "model" object needs a modelId from the project model library (use primitives or text instead)'); continue }
        o = makeScene3DObject(kind)
        if (id) o.id = id
        s.objects.push(o)
      }
      patchObject(o, r)
    }
  }
  if (Array.isArray(p.removeObjects)) s.objects = s.objects.filter(o => !(p.removeObjects as unknown[]).includes(o.id))
  if (p.replaceLights === true) s.lights = []
  if (Array.isArray(p.lights)) {
    for (const raw of p.lights.slice(0, 16)) {
      if (!raw || typeof raw !== 'object') continue
      const r = raw as Rec
      const id = str(r.id, 40)
      let l = id ? s.lights.find(x => x.id === id) : undefined
      if (!l) { l = { id: id ?? uid('l3d'), type: 'point', color: '#ffffff', intensity: 2, x: 0, y: 300, z: 600 }; s.lights.push(l) }
      patchLight(l, r)
    }
  }
  if (p.env && typeof p.env === 'object') {
    const e = p.env as Rec
    setIf(s.env, 'preset', oneOf(e.preset, ENVS)); setIf(s.env, 'intensity', num(e.intensity, 0, 10))
    setIf(s.env, 'background', bool(e.background)); setIf(s.env, 'bgColor', color(e.bgColor))
  }
  setIf(s, 'useCompCamera', bool(p.useCompCamera))
  if (p.camera && typeof p.camera === 'object') {
    const c = p.camera as Rec
    for (const k of ['x', 'y', 'z', 'tx', 'ty', 'tz'] as const) setIf(s.camera, k, num(c[k], -100000, 100000))
    setIf(s.camera, 'fov', num(c.fov, 5, 150)); setIf(s.camera, 'orbit', num(c.orbit, -720, 720))
    // an explicit scene camera means the AI wants it to drive the shot
    if (p.useCompCamera === undefined) s.useCompCamera = false
  }
  if (p.post && typeof p.post === 'object') {
    const q = p.post as Rec
    const R: Record<keyof typeof DEFAULT_SCENE_POST, [number, number]> = {
      exposure: [0, 8], bloom: [0, 6], bloomThreshold: [0, 1], bloomRadius: [0, 1], dof: [0, 1], focus: [1, 100000], aperture: [0, 1],
      ao: [0, 1], chroma: [0, 3], grain: [0, 1], vignette: [0, 1], saturation: [0, 3], contrast: [0, 3], toon: [0, 1], motionBlur: [0, 1], pass: [0, 3],
    }
    for (const k of Object.keys(R) as (keyof typeof R)[]) setIf(s.post, k, num(q[k], R[k][0], R[k][1]))
  }
}

export const SCENE3D_PROMPT = `
3D SCENES (Element-3D-style engine inside the app, three.js). Use these when the user asks for 3D text/logos/objects, a 3D scene, or 3D post-processing:
- scene3d_create {name?, start?, duration?, scene, keyframes?} — adds a 3D Scene layer on top (start/duration = comp seconds, default = whole comp).
- scene3d_update {clipId, scene, keyframes?} — edits an existing 3D Scene layer (kind "scene3d" in context).
  scene = {
    objects?: [{id, kind, ...}]  — kind: text | box | sphere | torus | ring | cylinder | cone | plane | knot | icosa | model (only with a modelId listed in context.models3d). Give each object a short id ("logo", "ring1") so keyframes can target it; an existing id is UPDATED.
      fields: text, font(helvetiker|optimer|gentilis), size(px, ~300), extrude(px), bevel(px), x,y,z (px, origin = comp centre, +y up, +z toward the viewer), rx,ry,rz (deg), scale, spinX/spinY/spinZ (deg per second),
      material: standard|matte|metal|chrome|gold|glass|toon|emissive|wire, color "#rrggbb", metalness, roughness, emissive "#rrggbb", emissiveIntensity (glow), opacity, outline (px toon outline), outlineColor, castShadow,
      replicate: {mode: none|ring|grid|spiral|line|sphere, count, radius, spacing, twist}
    removeObjects?: [ids], replaceObjects?: true,
    lights?: [{id, type: ambient|directional|point|spot|rim, color, intensity, x,y,z, shadows}], replaceLights?: true,
    env?: {preset: none|studio|sunset|night|neon|anime, intensity, background (show it), bgColor},
    useCompCamera?: bool (true = the comp Camera layer drives the scene), camera?: {x,y,z, tx,ty,tz (look-at target), fov, orbit (deg/s around target)},
    post?: {exposure, bloom (0-6), bloomThreshold, bloomRadius, dof (0-1), focus (px distance), aperture, ao, chroma, grain, vignette, saturation, contrast, toon (cel posterize 0-1), motionBlur (trail 0-1), pass (0 beauty,1 depth,2 alpha matte,3 normals)}
  }
  keyframes?: [{property, keyframes:[{time,value,easing?}]}] — time = seconds from the layer start. property channels: "o:<objectId>:<x|y|z|rx|ry|rz|scale|opacity|metalness|roughness|emissiveIntensity>", "l:<lightId>:<intensity|x|y|z>", "cam:<x|y|z|tx|ty|tz|fov|orbit>", "post:<bloom|exposure|dof|focus|chroma|grain|vignette|saturation|contrast|toon|motionBlur|bloomThreshold|bloomRadius|aperture>".
  You can also add keyframes later with add_keyframes on the layer using the same property names.
  Typical looks: chrome logo = material chrome + env studio + rim light; anime look = toon material + outline 4-8 + post.toon 0.5; neon = emissive + bloom 1.5-2.5 + env night; cinematic = dof 0.6 + grain 0.15 + vignette 0.35.`
