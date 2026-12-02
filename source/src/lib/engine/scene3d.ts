/**
 * ANIME STUDIO — 3D Scene layer renderer (Element-3D-style), built on three.js.
 *
 * One shared WebGL renderer draws every 3D Scene layer; each layer keeps its own
 * three.Scene / post chain and gets a 2D canvas copy the compositor uses as the
 * layer source. Units: comp px, origin at comp centre, +y up, +z toward viewer.
 */
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { FontLoader, type Font } from 'three/examples/jsm/loaders/FontLoader.js'
import { TextGeometry } from 'three/examples/jsm/geometries/TextGeometry.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { BokehPass } from 'three/examples/jsm/postprocessing/BokehPass.js'
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js'
import { AfterimagePass } from 'three/examples/jsm/postprocessing/AfterimagePass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'
import helvetiker from 'three/examples/fonts/helvetiker_bold.typeface.json'
import optimer from 'three/examples/fonts/optimer_bold.typeface.json'
import gentilis from 'three/examples/fonts/gentilis_bold.typeface.json'
import type { Clip, Scene3DClip, Scene3DObject, Scene3DLight, Scene3DSettings } from './types'
import { evalKeyframeTrack } from './keyframes'
import type { CamState } from './camera'
import { loadModel } from './modelLibrary'

const D2R = Math.PI / 180

// ---------------------------------------------------------------- shared renderer
let renderer: THREE.WebGLRenderer | null = null
function getRenderer(): THREE.WebGLRenderer | null {
  if (renderer) return renderer
  try {
    const cv = document.createElement('canvas')
    renderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' })
    renderer.setPixelRatio(1)
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFSoftShadowMap
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.setClearColor(0x000000, 0)
    cv.addEventListener('webglcontextlost', e => { e.preventDefault(); disposeAllScenes(); renderer = null })
  } catch { renderer = null }
  return renderer
}

const FONTS: Record<string, Font> = {}
function font(name?: string): Font {
  const k = name ?? 'helvetiker'
  if (!FONTS[k]) FONTS[k] = new FontLoader().parse((k === 'optimer' ? optimer : k === 'gentilis' ? gentilis : helvetiker) as never)
  return FONTS[k]
}

// ---------------------------------------------------------------- environments
const envCache = new Map<string, THREE.Texture>()
function envTexture(r: THREE.WebGLRenderer, preset: string): THREE.Texture | null {
  if (preset === 'none') return null
  const hit = envCache.get(preset)
  if (hit) return hit
  const pm = new THREE.PMREMGenerator(r)
  let tex: THREE.Texture
  if (preset === 'studio') tex = pm.fromScene(new RoomEnvironment(), 0.04).texture
  else {
    const G: Record<string, [string, string, string]> = {
      sunset: ['#ffb36b', '#ff5f8a', '#2a1440'], night: ['#1b2a5a', '#0b1024', '#000004'],
      neon: ['#ff3fb4', '#3ff0ff', '#120022'], anime: ['#9fd8ff', '#ffffff', '#c8e6ff'],
    }
    const [top, mid, bot] = G[preset] ?? G.anime
    const sc = new THREE.Scene()
    const geo = new THREE.SphereGeometry(10, 32, 16)
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, uniforms: { a: { value: new THREE.Color(top) }, b: { value: new THREE.Color(mid) }, c: { value: new THREE.Color(bot) } },
      vertexShader: 'varying vec3 p; void main(){ p = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: 'uniform vec3 a,b,c; varying vec3 p; void main(){ float h = normalize(p).y; vec3 col = h > 0.0 ? mix(b, a, h) : mix(b, c, -h); gl_FragColor = vec4(col * 1.4, 1.0); }',
    })
    sc.add(new THREE.Mesh(geo, mat))
    tex = pm.fromScene(sc, 0.02).texture
  }
  pm.dispose()
  envCache.set(preset, tex)
  return tex
}

// ---------------------------------------------------------------- materials
let toonGrad: THREE.DataTexture | null = null
function toonGradient(): THREE.DataTexture {
  if (toonGrad) return toonGrad
  const d = new Uint8Array([70, 70, 70, 255, 160, 160, 160, 255, 255, 255, 255, 255])
  toonGrad = new THREE.DataTexture(d, 3, 1, THREE.RGBAFormat)
  toonGrad.minFilter = toonGrad.magFilter = THREE.NearestFilter
  toonGrad.needsUpdate = true
  return toonGrad
}
function makeMaterial(o: Scene3DObject): THREE.Material {
  const color = new THREE.Color(o.color || '#ffffff')
  const opacity = o.opacity ?? 1, transparent = opacity < 1
  switch (o.material) {
    case 'matte': return new THREE.MeshStandardMaterial({ color, metalness: 0, roughness: 1, transparent, opacity })
    case 'metal': return new THREE.MeshStandardMaterial({ color, metalness: 1, roughness: o.roughness ?? 0.3, transparent, opacity })
    case 'chrome': return new THREE.MeshStandardMaterial({ color, metalness: 1, roughness: 0.04, transparent, opacity })
    case 'gold': return new THREE.MeshStandardMaterial({ color: o.color && o.color !== '#e9e9f0' ? color : new THREE.Color('#ffc94d'), metalness: 1, roughness: 0.22, transparent, opacity })
    case 'glass': return new THREE.MeshPhysicalMaterial({ color, metalness: 0, roughness: o.roughness ?? 0.05, transmission: 1, thickness: 60, ior: 1.45, transparent: true, opacity, envMapIntensity: 1.5 })
    case 'toon': return new THREE.MeshToonMaterial({ color, gradientMap: toonGradient(), transparent, opacity })
    case 'emissive': return new THREE.MeshStandardMaterial({ color, emissive: new THREE.Color(o.emissive || o.color), emissiveIntensity: o.emissiveIntensity ?? 2, transparent, opacity })
    case 'wire': return new THREE.MeshBasicMaterial({ color, wireframe: true, transparent, opacity })
    default: return new THREE.MeshStandardMaterial({ color, metalness: o.metalness ?? 0.2, roughness: o.roughness ?? 0.4, emissive: new THREE.Color(o.emissive || '#000000'), emissiveIntensity: o.emissiveIntensity ?? 0, transparent, opacity })
  }
}
/** Inverted-hull outline (toon / cel look). */
function outlineMaterial(width: number, color: string): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide, uniforms: { w: { value: width }, c: { value: new THREE.Color(color) } },
    vertexShader: 'uniform float w; void main(){ vec3 p = position + normalize(normal) * w; gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); }',
    fragmentShader: 'uniform vec3 c; void main(){ gl_FragColor = vec4(c, 1.0); }',
  })
}

// ---------------------------------------------------------------- geometry
function primitive(o: Scene3DObject): THREE.BufferGeometry {
  const s = Math.max(1, o.size ?? 300)
  switch (o.kind) {
    case 'box': return new THREE.BoxGeometry(s, s, s, 2, 2, 2)
    case 'sphere': return new THREE.SphereGeometry(s / 2, 64, 32)
    case 'torus': return new THREE.TorusGeometry(s / 2, s / 7, 48, 128)
    case 'ring': return new THREE.TorusGeometry(s / 2, s / 40, 16, 160)
    case 'cylinder': return new THREE.CylinderGeometry(s / 2, s / 2, s, 64)
    case 'cone': return new THREE.ConeGeometry(s / 2, s, 64)
    case 'plane': return new THREE.PlaneGeometry(s, s)
    case 'knot': return new THREE.TorusKnotGeometry(s / 3, s / 10, 220, 32)
    case 'icosa': return new THREE.IcosahedronGeometry(s / 2, 0)
    case 'text': {
      const bevel = Math.max(0, o.bevel ?? 0)
      const g = new TextGeometry(o.text || ' ', { font: font(o.font), size: s, depth: Math.max(0, o.extrude ?? 40), curveSegments: 10, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel * 0.6, bevelSegments: 5 })
      g.computeBoundingBox(); g.center(); g.computeVertexNormals()
      return g
    }
    default: return new THREE.BoxGeometry(s, s, s)
  }
}

interface ModelData { root: THREE.Object3D; clips: THREE.AnimationClip[] }
const modelCache = new Map<string, Promise<ModelData | null>>()
function fetchModel(id: string): Promise<ModelData | null> {
  let p = modelCache.get(id)
  if (!p) {
    p = loadModel(id).then(m => new Promise<ModelData | null>(res => {
      if (!m) return res(null)
      try {
        if (m.ext === 'obj') res({ root: new OBJLoader().parse(new TextDecoder().decode(m.data)), clips: [] })
        else new GLTFLoader().parse(m.ext === 'gltf' ? new TextDecoder().decode(m.data) : m.data, '', g => res({ root: g.scene, clips: g.animations }), () => res(null))
      } catch { res(null) }
    }))
    modelCache.set(id, p)
    void p.then(() => { try { window.dispatchEvent(new Event('as-scene3d-ready')) } catch { /* ssr */ } })
  }
  return p
}
const modelReady = new Map<string, ModelData | null>()

/** Build one object's visual (mesh / model) normalised to `size` px. */
function buildVisual(o: Scene3DObject): { node: THREE.Object3D; mixer?: THREE.AnimationMixer; clips?: THREE.AnimationClip[] } | null {
  const mat = makeMaterial(o)
  const addOutline = (mesh: THREE.Mesh, scale: number) => {
    if (!(o.outline && o.outline > 0)) return
    const ol = new THREE.Mesh(mesh.geometry, outlineMaterial(o.outline / Math.max(1e-6, scale), o.outlineColor || '#000000'))
    ol.renderOrder = -1
    mesh.add(ol)
  }
  if (o.kind === 'model') {
    if (!o.modelId) return null
    if (!modelReady.has(o.modelId)) { void fetchModel(o.modelId).then(d => modelReady.set(o.modelId!, d)); return null }
    const md = modelReady.get(o.modelId)
    if (!md) return null
    const root = md.root.clone(true)
    const box = new THREE.Box3().setFromObject(root)
    const dim = box.getSize(new THREE.Vector3()), ctr = box.getCenter(new THREE.Vector3())
    const k = Math.max(1, o.size ?? 300) / Math.max(1e-6, dim.x, dim.y, dim.z)
    const holder = new THREE.Group()
    root.position.sub(ctr)
    holder.add(root)
    holder.scale.setScalar(k)
    const keepTex = o.material === 'standard'
    root.traverse(ch => {
      const m = ch as THREE.Mesh
      if (!m.isMesh) return
      m.castShadow = o.castShadow !== false; m.receiveShadow = true
      if (!keepTex) m.material = mat
      addOutline(m, k)
    })
    const mixer = md.clips.length ? new THREE.AnimationMixer(root) : undefined
    if (mixer) for (const c of md.clips) mixer.clipAction(c).play()
    return { node: holder, mixer, clips: md.clips }
  }
  const mesh = new THREE.Mesh(primitive(o), mat)
  mesh.castShadow = o.castShadow !== false; mesh.receiveShadow = true
  addOutline(mesh, 1)
  return { node: mesh }
}

/** Element-style replicator: N clones laid out on a ring / grid / spiral / line / sphere. */
function replicate(o: Scene3DObject, visual: THREE.Object3D): THREE.Object3D {
  const r = o.replicate
  if (!r || r.mode === 'none' || r.count <= 1) return visual
  const g = new THREE.Group()
  const n = Math.min(400, Math.max(1, Math.round(r.count)))
  const tw = (r.twist ?? 0) * D2R
  const side = Math.ceil(Math.sqrt(n))
  for (let i = 0; i < n; i++) {
    const c = i === 0 ? visual : visual.clone(true)
    const t = i / n
    switch (r.mode) {
      case 'ring': { const a = t * Math.PI * 2; c.position.set(Math.cos(a) * r.radius, 0, Math.sin(a) * r.radius); c.rotation.y = -a + Math.PI / 2; break }
      case 'grid': { const gx = i % side, gy = Math.floor(i / side); c.position.set((gx - (side - 1) / 2) * r.spacing, ((side - 1) / 2 - gy) * r.spacing, 0); break }
      case 'spiral': { const a = i * 0.55; const rad = r.radius * (0.2 + 0.8 * t); c.position.set(Math.cos(a) * rad, (t - 0.5) * r.spacing * 4, Math.sin(a) * rad); c.rotation.y = -a; break }
      case 'line': c.position.set((i - (n - 1) / 2) * r.spacing, 0, 0); break
      case 'sphere': { const y = 1 - (i / Math.max(1, n - 1)) * 2, rad = Math.sqrt(1 - y * y), a = i * 2.39996323; c.position.set(Math.cos(a) * rad * r.radius, y * r.radius, Math.sin(a) * rad * r.radius); c.lookAt(0, 0, 0); break }
    }
    c.rotation.z += tw * i
    g.add(c)
  }
  return g
}

// ---------------------------------------------------------------- per-layer cache
interface ObjEntry { sig: string; holder: THREE.Group; mixer?: THREE.AnimationMixer; pending: boolean }
interface LayerScene {
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  objs: Map<string, ObjEntry>
  lights: Map<string, { sig: string; light: THREE.Light }>
  composer: EffectComposer | null
  passes: { bloom: UnrealBloomPass; bokeh: BokehPass; ao: GTAOPass | null; after: AfterimagePass; finish: ShaderPass } | null
  w: number; h: number
  out: HTMLCanvasElement
}
const layers = new Map<string, LayerScene>()

export function disposeAllScenes() {
  for (const L of layers.values()) L.scene.traverse(o => { const m = o as THREE.Mesh; if (m.isMesh) { m.geometry?.dispose() } })
  layers.clear()
}
export function disposeScene3D(clipId: string) { layers.delete(clipId) }

const FINISH = {
  uniforms: { tDiffuse: { value: null }, sat: { value: 1 }, con: { value: 1 }, chroma: { value: 0 }, grain: { value: 0 }, vig: { value: 0 }, toon: { value: 0 }, time: { value: 0 }, res: { value: new THREE.Vector2(1, 1) } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
  fragmentShader: `uniform sampler2D tDiffuse; uniform float sat, con, chroma, grain, vig, toon, time; uniform vec2 res; varying vec2 vUv;
    float h(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }
    void main(){ vec2 d = (vUv - 0.5) * chroma * 0.02; vec4 c = texture2D(tDiffuse, vUv);
      if (chroma > 0.0) { c.r = texture2D(tDiffuse, vUv + d).r; c.b = texture2D(tDiffuse, vUv - d).b; }
      float l = dot(c.rgb, vec3(0.2126,0.7152,0.0722));
      c.rgb = mix(vec3(l), c.rgb, sat); c.rgb = (c.rgb - 0.5) * con + 0.5;
      if (toon > 0.0) { float steps = mix(12.0, 3.0, toon); c.rgb = mix(c.rgb, floor(c.rgb * steps + 0.5) / steps, toon); }
      c.rgb += (h(vUv * res + time) - 0.5) * grain * 0.25;
      c.rgb *= 1.0 - vig * smoothstep(0.35, 0.95, length((vUv - 0.5) * vec2(1.2, 1.0)) * 1.3);
      c.a = max(c.a, clamp(l * 1.5, 0.0, 1.0) * step(0.001, l));
      gl_FragColor = vec4(clamp(c.rgb, 0.0, 1.0), clamp(c.a, 0.0, 1.0)); }`,
}

function objSig(o: Scene3DObject): string {
  const { x, y, z, rx, ry, rz, scale, spinX, spinY, spinZ, opacity, metalness, roughness, emissiveIntensity, name, visible, ...rest } = o
  void x; void y; void z; void rx; void ry; void rz; void scale; void spinX; void spinY; void spinZ; void opacity; void metalness; void roughness; void emissiveIntensity; void name; void visible
  return JSON.stringify(rest)
}

function makeLight(l: Scene3DLight): THREE.Light {
  const c = new THREE.Color(l.color)
  switch (l.type) {
    case 'ambient': return new THREE.AmbientLight(c, l.intensity)
    case 'point': { const p = new THREE.PointLight(c, l.intensity, 0, 0); p.castShadow = !!l.shadows; return p }
    case 'spot': { const s = new THREE.SpotLight(c, l.intensity, 0, 0.5, 0.4, 0); s.castShadow = !!l.shadows; return s }
    default: {
      const d = new THREE.DirectionalLight(c, l.intensity)
      d.castShadow = !!l.shadows && l.type !== 'rim'
      d.shadow.mapSize.set(2048, 2048)
      const sc = d.shadow.camera as THREE.OrthographicCamera
      sc.left = -2500; sc.right = 2500; sc.top = 2500; sc.bottom = -2500; sc.near = 1; sc.far = 10000
      d.shadow.bias = -0.0005
      return d
    }
  }
}

/** Keyframed numeric channel of the layer ("o:<id>:x", "cam:fov", "post:bloom", …). */
function kv(clip: Clip, key: string, t: number, base: number): number {
  const tr = clip.keyframes.find(k => k.property === key)
  if (!tr || !tr.keyframes.length) return base
  const v = evalKeyframeTrack(tr, t, base)
  return v === undefined || !Number.isFinite(v) ? base : v
}

/**
 * Render a 3D Scene layer at layer-local time `t`. `compCam` is the comp's
 * active camera layer (null → the scene's own camera). Returns a canvas or null.
 */
export function renderScene3D(clip: Scene3DClip, t: number, w: number, h: number, compW: number, compH: number, compCam: CamState | null): HTMLCanvasElement | null {
  const r = getRenderer()
  if (!r) return null
  const S: Scene3DSettings = clip.scene
  w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h))
  let L = layers.get(clip.id)
  if (!L) {
    const scene = new THREE.Scene()
    const out = document.createElement('canvas')
    L = { scene, camera: new THREE.PerspectiveCamera(45, w / h, 1, 200000), objs: new Map(), lights: new Map(), composer: null, passes: null, w: 0, h: 0, out }
    layers.set(clip.id, L)
  }
  const { scene } = L
  const px = w / compW // render px per comp px

  // ---- environment / background
  const env = envTexture(r, S.env?.preset ?? 'studio')
  scene.environment = env
  scene.environmentIntensity = S.env?.intensity ?? 1
  scene.background = S.env?.background ? (env && S.env.preset !== 'none' ? env : new THREE.Color(S.env.bgColor || '#000000')) : null

  // ---- objects (rebuild only when the structural signature changes)
  const seen = new Set<string>()
  for (const o of S.objects) {
    seen.add(o.id)
    const sig = objSig(o)
    let e = L.objs.get(o.id)
    if (!e || e.sig !== sig || e.pending) {
      if (e) { scene.remove(e.holder) }
      const vis = buildVisual(o)
      const holder = new THREE.Group()
      if (vis) holder.add(replicate(o, vis.node))
      scene.add(holder)
      e = { sig, holder, mixer: vis?.mixer, pending: !vis && o.kind === 'model' }
      L.objs.set(o.id, e)
    }
    const k = (f: string, b: number) => kv(clip, `o:${o.id}:${f}`, t, b)
    const hd = e.holder
    hd.visible = o.visible !== false && k('opacity', o.opacity ?? 1) > 0.001
    hd.position.set(k('x', o.x), k('y', o.y), k('z', o.z))
    hd.rotation.set((k('rx', o.rx) + (o.spinX ?? 0) * t) * D2R, (k('ry', o.ry) + (o.spinY ?? 0) * t) * D2R, (k('rz', o.rz) + (o.spinZ ?? 0) * t) * D2R)
    hd.scale.setScalar(Math.max(1e-4, k('scale', o.scale)))
    const op = k('opacity', o.opacity ?? 1), met = k('metalness', o.metalness ?? 0.2), rou = k('roughness', o.roughness ?? 0.4), emi = k('emissiveIntensity', o.emissiveIntensity ?? (o.material === 'emissive' ? 2 : 0))
    hd.traverse(n => {
      const m = (n as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined
      if (!m || !(n as THREE.Mesh).isMesh || (m as unknown as THREE.ShaderMaterial).isShaderMaterial) return
      m.opacity = op; m.transparent = op < 1 || o.material === 'glass'
      if (o.material === 'standard' && 'metalness' in m && o.kind !== 'model') { m.metalness = met; m.roughness = rou }
      if ('emissiveIntensity' in m && (o.material === 'emissive' || o.material === 'standard')) m.emissiveIntensity = emi
    })
    if (e.mixer && o.playAnim !== false) e.mixer.setTime(t)
  }
  for (const [id, e] of L.objs) if (!seen.has(id)) { scene.remove(e.holder); L.objs.delete(id) }

  // ---- lights
  const lseen = new Set<string>()
  for (const l of S.lights) {
    lseen.add(l.id)
    const sig = `${l.type}|${l.shadows}`
    let le = L.lights.get(l.id)
    if (!le || le.sig !== sig) {
      if (le) scene.remove(le.light)
      const light = makeLight(l)
      scene.add(light)
      if ((light as THREE.SpotLight).target) scene.add((light as THREE.SpotLight).target)
      le = { sig, light }
      L.lights.set(l.id, le)
    }
    const k = (f: string, b: number) => kv(clip, `l:${l.id}:${f}`, t, b)
    le.light.color.set(l.color)
    le.light.intensity = k('intensity', l.intensity)
    le.light.position.set(k('x', l.x), k('y', l.y), k('z', l.z))
  }
  for (const [id, le] of L.lights) if (!lseen.has(id)) { scene.remove(le.light); L.lights.delete(id) }

  // ---- camera
  const cam = L.camera
  if (S.useCompCamera && compCam) {
    const focal = Math.max(16, compCam.focalLength) / Math.max(0.01, compCam.zoom)
    cam.fov = 2 * Math.atan((compH / 2) / focal) / D2R
    cam.position.set(compCam.px, compCam.py, -compCam.pz)
    cam.rotation.order = 'ZYX'
    cam.rotation.set(-compCam.rx * D2R, -compCam.ry * D2R, compCam.rz * D2R)
  } else {
    const c = S.camera
    const k = (f: string, b: number) => kv(clip, `cam:${f}`, t, b)
    const tx = k('tx', c.tx), ty = k('ty', c.ty), tz = k('tz', c.tz)
    let x = k('x', c.x), z = k('z', c.z)
    const orbit = k('orbit', c.orbit) * t * D2R
    if (orbit) { const dx = x - tx, dz = z - tz; x = tx + dx * Math.cos(orbit) + dz * Math.sin(orbit); z = tz - dx * Math.sin(orbit) + dz * Math.cos(orbit) }
    cam.fov = k('fov', c.fov)
    cam.position.set(x, k('y', c.y), z)
    cam.lookAt(tx, ty, tz)
  }
  cam.aspect = w / h
  cam.near = 1; cam.far = 200000
  cam.updateProjectionMatrix()

  // ---- render (beauty + post, or a utility pass)
  if (r.domElement.width !== w || r.domElement.height !== h) r.setSize(w, h, false)
  const P = S.post
  const pk = (f: keyof typeof P, b: number) => kv(clip, `post:${f}`, t, b)
  r.toneMappingExposure = pk('exposure', P.exposure ?? 1)
  const pass = Math.round(P.pass ?? 0)
  if (pass > 0) {
    scene.overrideMaterial = pass === 1 ? new THREE.MeshDepthMaterial() : pass === 2 ? new THREE.MeshBasicMaterial({ color: 0xffffff }) : new THREE.MeshNormalMaterial()
    const bg = scene.background
    scene.background = pass === 2 ? new THREE.Color(0) : bg
    r.setRenderTarget(null); r.clear(); r.render(scene, cam)
    scene.overrideMaterial = null; scene.background = bg
  } else {
    if (!L.composer || L.w !== w || L.h !== h) {
      const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, format: THREE.RGBAFormat })
      const comp = new EffectComposer(r, rt)
      comp.setPixelRatio(1)
      comp.setSize(w, h)
      const rp = new RenderPass(scene, cam); rp.clearAlpha = 0
      comp.addPass(rp)
      let ao: GTAOPass | null = null
      try { ao = new GTAOPass(scene, cam, w, h); comp.addPass(ao) } catch { ao = null }
      const bokeh = new BokehPass(scene, cam, { focus: 1000, aperture: 0.02, maxblur: 0.02 })
      comp.addPass(bokeh)
      const bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.6, 0.4, 0.75)
      comp.addPass(bloom)
      const after = new AfterimagePass(0)
      comp.addPass(after)
      const finish = new ShaderPass(FINISH)
      comp.addPass(finish)
      comp.addPass(new OutputPass())
      L.composer = comp; L.passes = { bloom, bokeh, ao, after, finish }; L.w = w; L.h = h
    }
    const ps = L.passes!
    ;(ps.bokeh as unknown as { camera: THREE.Camera }).camera = cam
    const dof = pk('dof', P.dof)
    ps.bokeh.enabled = dof > 0.001
    const bu = (ps.bokeh as unknown as { uniforms: Record<string, { value: number }> }).uniforms
    bu.focus.value = pk('focus', P.focus); bu.aperture.value = pk('aperture', P.aperture) * 0.001 * dof; bu.maxblur.value = 0.02 * dof
    const bl = pk('bloom', P.bloom)
    ps.bloom.enabled = bl > 0.001
    ps.bloom.strength = bl; ps.bloom.threshold = pk('bloomThreshold', P.bloomThreshold); ps.bloom.radius = pk('bloomRadius', P.bloomRadius)
    if (ps.ao) { ps.ao.enabled = (P.ao ?? 0) > 0.001; (ps.ao as unknown as { blendIntensity: number }).blendIntensity = P.ao ?? 0 }
    const mb = pk('motionBlur', P.motionBlur ?? 0)
    ps.after.enabled = mb > 0.001
    ;(ps.after.uniforms as Record<string, { value: number }>).damp.value = Math.min(0.97, mb * 0.9)
    const fu = ps.finish.uniforms as Record<string, { value: unknown }>
    fu.sat.value = pk('saturation', P.saturation); fu.con.value = pk('contrast', P.contrast); fu.chroma.value = pk('chroma', P.chroma)
    fu.grain.value = pk('grain', P.grain); fu.vig.value = pk('vignette', P.vignette); fu.toon.value = pk('toon', P.toon); fu.time.value = t * 60
    ;(fu.res.value as THREE.Vector2).set(w, h)
    L.composer.render()
  }
  void px

  // ---- copy out (the shared renderer canvas is reused by the next scene layer)
  const out = L.out
  if (out.width !== w || out.height !== h) { out.width = w; out.height = h }
  const ctx = out.getContext('2d')
  if (!ctx) return null
  ctx.clearRect(0, 0, w, h)
  ctx.drawImage(r.domElement, 0, 0)
  return out
}

/** True while a referenced model is still loading (UI shows "cargando"). */
export function scene3DPending(clip: Scene3DClip): boolean {
  const L = layers.get(clip.id)
  return !!L && [...L.objs.values()].some(e => e.pending)
}
