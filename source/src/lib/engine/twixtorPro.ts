/**
 * ANIME STUDIO — TWIXTOR PRO · Motor de interpolación estilo Twixtor (After Effects)
 * ===================================================================================
 * Módulo STANDALONE 100% ADITIVO para anime-studio. NO modifica ningún archivo
 * existente: se registra como gancho de síntesis con PRIORIDAD sobre el motor
 * de flujo óptico actual y degrada elegantemente a él.
 *
 * REGLA DE ORO: TODOS los controles son los de Twixtor Pro en After Effects.
 * Lista verificada contra RE:Vision Effects (revisionfx.com/products/twixtor/
 * after-effects, release-notes y manual OFX Pro). El efecto 'twixtor' de la app
 * ya expone la UI base (effects.ts L30-43) y este módulo HONRA TODOS los
 * controles, registrando EN RUNTIME los que faltan (sin tocar effects.ts):
 *
 *   Control AE (Twixtor Pro)          → backend Twixtor Pro
 *   ----------------------------------+------------------------------------------
 *   Input: Frame Rate (inputFps)      → fps de fuente (0 = auto → AssetMeta.fps)
 *   Time Remap Mode (mode)            → Speed % / Frame Num — resuelto por
 *                                       speed.ts twixtorSourceTime() (integración
 *                                       de la curva a 120 Hz, igual que AE)
 *   Speed % (speed, keyframable)      → ídem, con Graph Editor (fx:<id>:speed)
 *   Frame Num (frameNum)              → ídem
 *   Frame Interp (interp)             → 0 Nearest → backend 'nearest'
 *                                       1 Blend → backend 'blend'
 *                                       2 Motion Weighted Blend → 'rife' (PC) o
 *                                         'flow' (móvil/web) — el Twixtor de verdad
 *   Motion Vectors (vectors)          → No Motion Vectors / Sloppy / Best / Ultra
 *                                       → calidad del flujo (Sloppy = 1/4 res,
 *                                       Best = res completa, Ultra = +res)
 *   Vector Detail (vectorDetail)      → "Vector Image Details" → escala la
 *                                       resolución de trabajo del flujo (0.5 = 1×)
 *   Image Prep (imagePrep)            → None / Contrast-Edge Enhance (para footage
 *                                       oscura o plana, igual que en Twixtor)
 *   Smart Blend (smartBlend)          → mezcla inteligente en cortes de escena
 *   Warping (warping)                 → Inverse / Forward — elige el warp que
 *                                       domina cuando Motion Weighted Blend es
 *                                       extremo (0 o 100)
 *   ── registrados EN RUNTIME por este módulo (aparecen en la Inspector UI,
 *      keyframables, idempotente) ──
 *   Motion Sensitivity (motionSens)   → 0..100, default 70 (el default de
 *                                       Twixtor 8 según release notes). Bajo =
 *                                       menos píxeles moviéndose (menos warp),
 *                                       alto = tracking agresivo → ajusta nivel
 *                                       de calidad y resolución de trabajo
 *   Motion Weighted Blend (mwBlend)   → 0..100, default 50 → mezcla el warp
 *                                       Inverse con el Forward ponderada por
 *                                       movimiento (warp dual, como AE)
 *   Foreground / Background (fgbg)    → Off / Luma Matte / Alpha → separa plano
 *                                       cercano y fondo y los compone con el
 *                                       matte (en AE Pro es una capa matte
 *                                       externa; acá el matte es interno)
 *   Source Split (sourceSplit)        → 0..100, default 50 → umbral % del matte
 *                                       luma que separa FG/BG
 *   Motion Blur (shutterAngle)        → Shutter Angle 0..360 (0 = off), como el
 *                                       "add motion blur" de Twixtor
 *   Cuts marking                      → detección automática de cortes (luma),
 *                                       en el corte se usa el frame real
 *                                       (Smart Blend cruza suave si está on)
 *
 * Controles Pro de AE NO replicables 1:1 en el motor web (documentados, no
 * falsificados): Guiding con 12 tracking points / splines (requiere UI de
 * puntos que la app no tiene), import/export de secuencias de Motion Vectors
 * externas y hasta 4 mattes de capas externas. Su equivalente funcional acá:
 * la calidad de vectors (Motion Vectors), los cortes automáticos y el matte
 * interno de FG/BG.
 *
 * BACKENDS (por orden de calidad, elegidos por Frame Interp / auto):
 *   'rife'    → RIFE 4.6 neuronal vía rife-ncnn-vulkan (app de PC, Vulkan) —
 *               la misma familia de modelos que Flowframes.
 *   'flow'    → GPU Horn–Schunck propio (PairInterpolator de interpolation.ts).
 *   'blend'   → mezcla ponderada por movimiento (Frame Interp: Blend).
 *   'nearest' → sin interpolación (Frame Interp: Nearest / diagnóstico).
 *
 * INTEGRACIÓN MÍNIMA (guía completa en TWIXTOR-PRO-INTEGRACION.md + script):
 *   1) Los 2 archivos TS ya viven en src/lib/engine/ (este PR es solo-additivo)
 *   2) buildTwixtorProSession() instala el gancho sola la primera vez
 *   3) El wiring (1 línea en preload/main + 2 call-sites) lo hace
 *      scripts/apply-twixtor-pro.mjs — todo aditivo, con --revert.
 *
 * Contratos que respeta (verificados contra el repo, commit 57dd00ca):
 *   mediaManager.synthesisHook / synthesisCovers  (mediaManager.ts L40-45)
 *   clipSourceTime(clip, localTime)               (speed.ts L164)
 *   PairInterpolator(quality, maxDim).setPair().synth()  (interpolation.ts L1359)
 *   decodeAllFrames(blob, onFrame, opts)          (mp4Frames.ts L134)
 *   mediaManager.urlOf / assets / seek            (mediaManager.ts)
 *   EFFECT_DEFS (effects.ts L12)                  → params nuevos en runtime
 */

import { clipSourceTime } from './speed'
import type { Clip, VideoClip, EffectInstance, ProjectDoc } from './types'
import { PairInterpolator, type InterpQuality } from './interpolation'
import { decodeAllFrames } from '../media/mp4Frames'
import { mediaManager } from '../media/mediaManager'
import { rifeAvailable, rifeSynthPair } from './twixtorRife'
import { EFFECT_DEFS } from './effects'

// ---------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------

export type TwixtorBackend = 'rife' | 'flow' | 'blend' | 'nearest'

/** Calidad → parámetros de trabajo (inspirado en los TIERS de interpolation.ts). */
export interface TwixtorQualityTier {
  workMaxDim: number    // lado mayor del frame de trabajo (acá se calcula el flujo)
  grid: number          // in-betweens por par para RIFE (grid 8 = t cuantizado a 1/8)
}

export const TWIXTOR_TIERS: Record<InterpQuality, TwixtorQualityTier> = {
  fast:     { workMaxDim: 512,  grid: 4 },
  balanced: { workMaxDim: 768,  grid: 8 },
  quality:  { workMaxDim: 1024, grid: 12 },
}

export interface TwixtorProgress {
  phase: 'extract' | 'synth' | 'ready'
  progress: number      // 0..1
  message: string
}

/** Misma forma de uso que InterpSession (getFrame / covers / dispose). */
export interface TwixtorSession {
  clipId: string
  from: number          // segundos de fuente (ventana cubierta)
  to: number
  fps: number           // fps de fuente efectivo (240 en los clips RIFE)
  backend: TwixtorBackend
  quality: InterpQuality
  status: 'extracting' | 'synthesizing' | 'ready' | 'error'
  progress: number
  error?: string
  /** Frame sintetizado para un tiempo de fuente exacto, o null si no cubre. */
  getFrame(sourceTime: number): HTMLCanvasElement | ImageBitmap | null
  covers(sourceTime: number): boolean
  dispose(): void
}

export interface TwixtorOptions {
  /** Si no se pasa, se resuelve del control Frame Interp del efecto. */
  backend?: TwixtorBackend | 'auto'
  /** Shutter Angle en grados (0 = off). Si no se pasa, se lee del efecto. */
  shutterDeg?: number
  /** fps de la composición de salida: define los tiempos que se sintetizan. */
  outFps?: number
  onProgress?: (p: TwixtorProgress) => void
  isCancelled?: () => boolean
}

// ---------------------------------------------------------------------------
// Controles Twixtor → decisión de backend (igual que AE)
// ---------------------------------------------------------------------------

/** Frame Interp del efecto → backend. 2 = Motion Weighted Blend (el Twixtor real). */
function backendFromFrameInterp(fx: EffectInstance | null): TwixtorBackend | null {
  if (!fx) return null
  const interp = Math.round(fx.params.interp ?? 2)
  return interp === 0 ? 'nearest' : interp === 1 ? 'blend' : null // null = motor completo (rife/flow)
}

/** Vector Detail (0..1, default 0.5) → multiplicador de resolución de trabajo. */
function detailScale(fx: EffectInstance | null): number {
  const vd = fx ? (fx.params.vectorDetail ?? 0.5) : 0.5
  return Math.min(1.5, Math.max(0.5, vd * 2))
}

/** Motion Sensitivity (0..100, default 70) → multiplicador de resolución extra. */
function sensitivityScale(fx: EffectInstance | null): number {
  const sens = fx ? (fx.params.motionSens ?? 70) : 70
  return Math.min(1.4, Math.max(0.6, 0.6 + 0.8 * Math.min(100, Math.max(0, sens)) / 100))
}

// ---------------------------------------------------------------------------
// Estado de sesiones + gancho de síntesis
// ---------------------------------------------------------------------------

const sessions = new Map<string, TwixtorSessionImpl>()
/** Igual que TextureSource de compositor.ts — declarado local para no importarlo. */
type TexSource = HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement
type SynthHook = (clip: VideoClip, sourceTime: number) => TexSource | null
let installedHook: SynthHook | null = null
let previousHook: SynthHook | null = null
let previousCovers: ((clip: VideoClip, sourceTime: number) => boolean) | null = null
let outMaxPx = 1920

/** Límite de resolución de salida (el exporter lo sube, igual que setInterpOutputMax). */
export function setTwixtorOutputMax(px: number) { outMaxPx = Math.max(160, px || 1920) }
export function getTwixtorOutputMax() { return outMaxPx }

function sessionKey(clipId: string) { return `${clipId}:twixtorpro` }

function emit(name: string, detail: unknown) {
  try { window.dispatchEvent(new CustomEvent(name, { detail })) } catch { /* SSR */ }
}

/**
 * Registra el gancho de síntesis con prioridad: primero una sesión Twixtor Pro
 * lista para el clip; si no cubre ese tiempo, cae al gancho anterior (el motor
 * de flujo óptico integrado) y finalmente al decodificador normal.
 * Idempotente y resistente: si otro módulo pisa el gancho (p. ej. el clear del
 * motor viejo), se reinstala en la próxima llamada.
 */
export function installTwixtorProHook(): void {
  if (installedHook && mediaManager.synthesisHook === installedHook) return
  previousHook = mediaManager.synthesisHook
  previousCovers = mediaManager.synthesisCovers
  installedHook = (clip, sourceTime) => {
    const s = sessions.get(sessionKey(clip.id))
    if (s && s.status === 'ready') {
      const f = s.getFrame(sourceTime)
      if (f) return f
    }
    return previousHook ? previousHook(clip, sourceTime) : null
  }
  mediaManager.synthesisHook = installedHook
  mediaManager.synthesisCovers = (clip, sourceTime) => {
    const s = sessions.get(sessionKey(clip.id))
    if (s && s.status === 'ready' && s.covers(sourceTime)) return true
    return previousCovers ? previousCovers(clip, sourceTime) : false
  }
}

/**
 * Registra los controles Twixtor Pro de AE que faltan en la UI del efecto — EN
 * RUNTIME, sin tocar effects.ts. Idempotente. El Inspector los renderiza
 * genéricamente (def.params.map con choices → select, resto → SliderRow
 * keyframable) y evalEffectParam resuelve sus defaults dinámicamente
 * (EFFECT_MAP[type]?.params.find en keyframes.ts L148), así que también los
 * efectos ya creados los muestran con el default correcto.
 */
export function registerTwixtorProControls(): void {
  const def = EFFECT_DEFS.find(e => e.type === 'twixtor')
  if (!def) return
  type P = { key: string; label: string; min: number; max: number; step: number; default: number; uniform: string; choices?: string[] }
  const add = (p: P) => { if (!def.params.some(q => q.key === p.key)) (def.params as unknown as P[]).push(p) }
  add({ key: 'motionSens', label: 'Motion Sensitivity', min: 0, max: 100, step: 1, default: 70, uniform: 'tw' })
  add({ key: 'mwBlend', label: 'Motion Weighted Blend', min: 0, max: 100, step: 1, default: 50, uniform: 'tw' })
  add({ key: 'fgbg', label: 'Foreground / Background', min: 0, max: 2, step: 1, default: 0, uniform: 'tw', choices: ['Off', 'Luma Matte', 'Alpha'] })
  add({ key: 'sourceSplit', label: 'Source Split', min: 0, max: 100, step: 1, default: 50, uniform: 'tw' })
  add({ key: 'shutterAngle', label: 'Motion Blur (Shutter Angle)', min: 0, max: 360, step: 1, default: 0, uniform: 'tw' })
}

export function getTwixtorSession(clipId: string): TwixtorSession | null {
  return sessions.get(sessionKey(clipId)) ?? null
}

export function disposeTwixtorSession(clipId: string) {
  const s = sessions.get(sessionKey(clipId))
  if (s) { s.dispose(); sessions.delete(sessionKey(clipId)) }
}

export function disposeAllTwixtorSessions() {
  for (const [k, s] of [...sessions]) { s.dispose(); sessions.delete(k) }
}

export function listTwixtorSessions() {
  return [...sessions.values()].map(s => ({
    clipId: s.clipId, backend: s.backend, quality: s.quality,
    status: s.status, from: s.from, to: s.to, fps: s.fps,
  }))
}

// ---------------------------------------------------------------------------
// Curva de tiempo: velocidad → tiempo de fuente (misma matemática que AE)
// ---------------------------------------------------------------------------

/**
 * Frames reales por segundo del clip: el "Input: Frame Rate" del Twixtor de AE.
 * Con clips RIFE 240 fps vale asset.fps; con 23.976 usa ese valor exacto.
 */
function sourceFpsOf(clip: VideoClip, fx: EffectInstance | null): number {
  const explicit = fx ? fx.params.inputFps : 0
  if (explicit && explicit > 0) return explicit
  return Math.max(1, mediaManager.assets.get(clip.assetId)?.fps || 30)
}

export interface RetimePlan {
  /** slot de salida → tiempo de fuente (segundos desde el inicio del asset). */
  srcTimes: number[]
  outFps: number
  fps: number            // fps de fuente
  frameDur: number       // 1/fps de fuente
}

/**
 * Plan de retime: enumera los cuadros de salida (a outFps) y les asigna el
 * tiempo de fuente que pide clipSourceTime — que YA integra el Speed % del
 * efecto Twixtor (con keyframes), el Frame Num, los remaps y las curvas.
 * Nada se recalcula acá: mismo número que el compositor pide en preview.
 */
export function planRetime(clip: VideoClip, outSeconds: number, outFps: number,
  fx: EffectInstance | null): RetimePlan {
  const fps = sourceFpsOf(clip, fx)
  const n = Math.max(1, Math.round(outSeconds * outFps))
  const srcTimes: number[] = []
  for (let k = 0; k < n; k++) {
    const local = k / outFps
    srcTimes.push(clipSourceTime(clip, Math.min(local, Math.max(0, outSeconds - 1e-4))))
  }
  return { srcTimes, outFps, fps, frameDur: 1 / fps }
}

// ---------------------------------------------------------------------------
// Detección de cortes (misma heurística que videolab.ts, copiada para no editar)
// ---------------------------------------------------------------------------

function lumaThumb(c: HTMLCanvasElement | ImageBitmap): Float32Array {
  const t = document.createElement('canvas')
  t.width = 64; t.height = 36
  const x = t.getContext('2d', { willReadFrequently: true })!
  x.drawImage(c as CanvasImageSource, 0, 0, 64, 36)
  const d = x.getImageData(0, 0, 64, 36).data
  const out = new Float32Array(64 * 36)
  for (let i = 0; i < out.length; i++) out[i] = (d[i * 4] * 0.2126 + d[i * 4 + 1] * 0.7152 + d[i * 4 + 2] * 0.0722) / 255
  return out
}

function isSceneCut(a: Float32Array, b: Float32Array): boolean {
  let s = 0
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i])
  return s / a.length > 0.18
}

// ---------------------------------------------------------------------------
// Utilidades de canvas
// ---------------------------------------------------------------------------

function dims(src: HTMLCanvasElement | ImageBitmap): [number, number] {
  return [src.width, src.height]
}

function scaleToCanvas(src: HTMLCanvasElement | ImageBitmap, maxDim: number, enhance = false): HTMLCanvasElement {
  const [w, h] = dims(src)
  const sc = Math.min(1, maxDim / Math.max(w, h))
  const c = document.createElement('canvas')
  c.width = Math.max(2, Math.round(w * sc) & ~1)
  c.height = Math.max(2, Math.round(h * sc) & ~1)
  const x = c.getContext('2d')!
  // Image Prep: Contrast/Edge Enhance — igual que el control de Twixtor para
  // footage oscura o plana: ayuda al tracking sin cambiar el frame base.
  if (enhance) { try { x.filter = 'contrast(1.18) saturate(1.08) brightness(1.04)' } catch { /* viejo */ } }
  x.drawImage(src as CanvasImageSource, 0, 0, c.width, c.height)
  x.filter = 'none'
  return c
}

function upToOutput(work: HTMLCanvasElement | ImageBitmap, maxPx: number): HTMLCanvasElement {
  const [w, h] = dims(work)
  const c = document.createElement('canvas')
  const sc = Math.min(4, Math.max(1, maxPx / Math.max(w, h)))
  c.width = Math.round(w * sc); c.height = Math.round(h * sc)
  const x = c.getContext('2d')!
  x.imageSmoothingQuality = 'high'
  x.drawImage(work as CanvasImageSource, 0, 0, c.width, c.height)
  return c
}

function cloneCanvas(src: HTMLCanvasElement | ImageBitmap): HTMLCanvasElement {
  const [w, h] = dims(src)
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  c.getContext('2d')!.drawImage(src as CanvasImageSource, 0, 0)
  return c
}

/** Invierte un matte (alpha 1−a) para el flip de Warping en el composite FG/BG. */
function invertCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const c = cloneCanvas(src)
  const x = c.getContext('2d', { willReadFrequently: true })!
  const d = x.getImageData(0, 0, c.width, c.height)
  for (let i = 0; i < d.data.length; i += 4) d.data[i + 3] = 255 - d.data[i + 3]
  x.putImageData(d, 0, 0)
  return c
}

/** Mezcla A con peso (1-frac) sobre B con peso frac (Frame Interp: Blend). */
function blendWeighted(a: HTMLCanvasElement | ImageBitmap, b: HTMLCanvasElement | ImageBitmap,
  frac: number, maxDim: number): HTMLCanvasElement {
  const out = scaleToCanvas(b, maxDim)
  const x = out.getContext('2d')!
  x.globalAlpha = 1
  x.drawImage(b as CanvasImageSource, 0, 0, out.width, out.height)
  x.globalAlpha = 1 - frac
  x.drawImage(a as CanvasImageSource, 0, 0, out.width, out.height)
  x.globalAlpha = 1
  return out
}

/** Video element efímero para el camino de extracción por seeks. */
function openVideo(url: string): Promise<HTMLVideoElement> {
  return new Promise((res, rej) => {
    const el = document.createElement('video')
    el.muted = true; el.playsInline = true; el.preload = 'auto'; el.crossOrigin = 'anonymous'
    const t = setTimeout(() => rej(new Error('video load timeout')), 20000)
    el.onloadeddata = () => { clearTimeout(t); res(el) }
    el.onerror = () => { clearTimeout(t); rej(new Error('video load error')) }
    el.src = url
    el.load()
  })
}

// ---------------------------------------------------------------------------
// Sesión Twixtor Pro
// ---------------------------------------------------------------------------

interface WorkFrame { c: HTMLCanvasElement; luma: Float32Array }

const MAX_WINDOW_FRAMES = 1024 // techo de memoria; si pasa, se muestrea con step

class TwixtorSessionImpl implements TwixtorSession {
  clipId: string
  from = 0
  to = 0
  fps = 30
  backend: TwixtorBackend
  quality: InterpQuality
  status: TwixtorSession['status'] = 'extracting'
  progress = 0
  error?: string

  private tier: TwixtorQualityTier
  private workDim: number
  private enhance: boolean      // Image Prep: Contrast/Edge Enhance
  private smartBlend: boolean   // Smart Blend (cortes)
  private forwardWarp: boolean  // Warping: Forward
  private mwBlend = 0.5         // Motion Weighted Blend 0..1 (AE 0..100, def 50)
  private fgbgMode = 0          // Foreground/Background: 0 Off · 1 Luma · 2 Alpha
  private sourceSplit = 0.5     // Source Split % (umbral del matte luma)
  private frames: WorkFrame[] = []          // frames de trabajo (toda la ventana)
  private times: number[] = []              // tiempo de fuente de cada frame
  private outCache = new Map<number, HTMLCanvasElement | ImageBitmap>() // slot de salida → frame
  private matteCache = new Map<string, HTMLCanvasElement>() // matte FG/BG por frame
  private flow: PairInterpolator | null = null
  private rifeCache = new Map<string, HTMLCanvasElement>() // `pair:quant` → canvas
  private shut = 0
  private disposed = false
  private windowSeconds = 0

  constructor(clipId: string, backend: TwixtorBackend, quality: InterpQuality,
    tier: TwixtorQualityTier, workDim: number, fx: EffectInstance | null) {
    this.clipId = clipId
    this.backend = backend
    this.quality = quality
    this.tier = tier
    this.workDim = Math.round(tier.workMaxDim * workDim)
    this.enhance = !!fx && Math.round(fx.params.imagePrep ?? 0) === 1
    this.smartBlend = !!fx && Math.round(fx.params.smartBlend ?? 0) === 1
    this.forwardWarp = !!fx && Math.round(fx.params.warping ?? 0) === 1
    this.mwBlend = Math.min(1, Math.max(0, (fx ? (fx.params.mwBlend ?? 50) : 50) / 100))
    this.fgbgMode = Math.max(0, Math.min(2, Math.round(fx ? (fx.params.fgbg ?? 0) : 0)))
    this.sourceSplit = Math.min(1, Math.max(0, (fx ? (fx.params.sourceSplit ?? 50) : 50) / 100))
    this.shut = Math.max(0, Math.min(360, fx ? (fx.params.shutterAngle ?? 0) : 0))
  }

  covers(sourceTime: number): boolean {
    return this.status === 'ready' && sourceTime >= this.from - 1e-4 && sourceTime <= this.to + 1e-4
  }

  dispose() {
    this.disposed = true
    this.frames = []
    this.outCache.clear()
    this.rifeCache.clear()
    this.matteCache.clear()
    this.flow?.dispose()
    this.flow = null
  }

  private outStep(): number { return 1 / 60 } // el bake hornea slots a 60/s

  /** getFrame para preview/export: slot horneado más cercano, o síntesis on-demand. */
  getFrame(sourceTime: number): HTMLCanvasElement | ImageBitmap | null {
    if (!this.covers(sourceTime)) return null
    const k = Math.round((sourceTime - this.from) / this.outStep())
    const hit = this.outCache.get(k)
    if (hit) return hit
    return this.synthAt(sourceTime)
  }

  /** Síntesis exacta en un tiempo de fuente arbitrario (on-demand). */
  private synthAt(st: number): HTMLCanvasElement | null {
    if (this.frames.length === 0) return null
    const i = this.pairIndexFor(st)
    const A = this.frames[i]
    if (!A) return null
    const B = this.frames[i + 1]
    if (!B) return upToOutput(A.c, outMaxPx)
    let frac = (st - this.times[i]) / Math.max(1e-6, this.times[i + 1] - this.times[i])
    frac = Math.min(1, Math.max(0, frac))
    if (frac < 0.002) return upToOutput(A.c, outMaxPx)
    if (frac > 0.998) return upToOutput(B.c, outMaxPx)
    return this.makeInBetween(i, frac, A, B)
  }

  private pairIndexFor(st: number): number {
    let lo = 0, hi = this.times.length - 1
    if (hi < 1) return 0
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1
      if (this.times[mid] <= st) lo = mid; else hi = mid
    }
    return lo
  }

  private makeInBetween(i: number, frac: number, A: WorkFrame, B: WorkFrame): HTMLCanvasElement | null {
    const cut = isSceneCut(A.luma, B.luma)
    if (cut) {
      // En el corte se usa el frame real (cuts marking de Twixtor). Con Smart
      // Blend activado se cruza suave para evitar el "pop" (como Twixtor).
      if (this.smartBlend) return blendWeighted(A.c, B.c, frac, this.workDim)
      return upToOutput(frac < 0.5 ? A.c : B.c, outMaxPx)
    }
    switch (this.backend) {
      case 'nearest': return upToOutput(frac < 0.5 ? A.c : B.c, outMaxPx)
      case 'blend': return blendWeighted(A.c, B.c, frac, this.workDim)
      case 'flow': {
        if (!this.flow) this.flow = new PairInterpolator(this.quality, this.workDim)
        const dual = this.dualWarpNeeded()
        if (!dual && this.forwardWarp) {
          // Warping: Forward puro (flujo B→A, muestreo en 1−frac)
          this.flow.setPair(B.c, A.c)
          return upToOutput(this.flow.synth(1 - frac), outMaxPx)
        }
        // Inverse: flujo A→B muestreado en frac (base). Con Motion Weighted
        // Blend o FG/BG se estima también el Forward y se combinan.
        this.flow.setPair(A.c, B.c)
        const inv = this.flow.synth(frac)
        if (!dual) return upToOutput(inv, outMaxPx)
        this.flow.setPair(B.c, A.c)
        const fwd = this.flow.synth(1 - frac)
        return upToOutput(this.combineWarps(inv, fwd, i, frac), outMaxPx)
      }
      case 'rife': return this.rifeBetween(i, frac, A, B)
    }
  }

  private rifeKey(i: number, quant: number) { return `${i}:${quant}` }

  // ---- warp dual: Motion Weighted Blend + Foreground/Background ----------

  /** ¿Hace falta el warp bidireccional? (MWB ≠ puro o FG/BG activo) */
  private dualWarpNeeded(): boolean {
    return this.fgbgMode !== 0 || this.mwBlend > 0.01
  }

  /** Peso Forward del mix: Warping de AE elige el lado dominante cuando el
   *  Motion Weighted Blend es extremo. Inverse+0 → Inverse puro;
   *  Forward+0 → Forward puro; cualquier lado+50 → mezcla 50/50. */
  private fwdWeight(): number {
    return this.forwardWarp ? 1 - this.mwBlend : this.mwBlend
  }

  /**
   * Combina el warp Inverse con el Forward:
   *  - Foreground/Background (fgbgMode ≠ 0): matte por píxel — el plano FG
   *    (matte=1) toma el warp Forward y el BG el Inverse (o al revés si
   *    Warping=Forward). Reduce el tearing donde los planos se cruzan, el
   *    mismo objetivo que la separación FG/BG de Twixtor Pro.
   *  - Motion Weighted Blend (fgbgMode = 0): peso global mwBlend.
   */
  private combineWarps(inv: HTMLCanvasElement, fwd: HTMLCanvasElement,
    pairIdx: number, frac: number): HTMLCanvasElement {
    if (this.fgbgMode !== 0) {
      const matte = this.matteBetween(pairIdx, frac)
      if (matte) {
        const effMatte = this.forwardWarp ? invertCanvas(matte) : matte
        const base = this.forwardWarp ? fwd : inv
        const over = this.forwardWarp ? inv : fwd
        const masked = cloneCanvas(over)
        const mx = masked.getContext('2d')!
        mx.globalCompositeOperation = 'destination-in'
        mx.drawImage(effMatte, 0, 0)
        const out = cloneCanvas(base)
        out.getContext('2d')!.drawImage(masked, 0, 0)
        return out
      }
    }
    const wFwd = this.fwdWeight()
    if (wFwd <= 0.001) return inv
    if (wFwd >= 0.999) return fwd
    const out = cloneCanvas(inv)
    const x = out.getContext('2d')!
    x.globalAlpha = wFwd
    x.drawImage(fwd, 0, 0)
    x.globalAlpha = 1
    return out
  }

  /** Matte FG/BG del frame idx (media resolución, cacheado con techo). */
  private matteOf(idx: number): HTMLCanvasElement | null {
    const f = this.frames[idx]
    if (!f) return null
    const hit = this.matteCache.get(`m${idx}`)
    if (hit) return hit
    const [w, h] = dims(f.c)
    const mw = Math.max(8, w >> 1), mh = Math.max(8, h >> 1)
    const m = document.createElement('canvas')
    m.width = mw; m.height = mh
    const x = m.getContext('2d', { willReadFrequently: true })!
    x.drawImage(f.c as CanvasImageSource, 0, 0, mw, mh)
    if (this.fgbgMode === 2) {
      // Alpha: el propio canal alfa es el matte (footage RGB+A, como Twixtor Pro)
    } else {
      // Luma: umbral = Source Split % con borde suave ±6 %
      const d = x.getImageData(0, 0, mw, mh)
      const thr = this.sourceSplit, e = 0.06
      for (let i = 0; i < d.data.length; i += 4) {
        const l = (d.data[i] * 0.2126 + d.data[i + 1] * 0.7152 + d.data[i + 2] * 0.0722) / 255
        const a = Math.min(1, Math.max(0, (l - (thr - e)) / (2 * e)))
        d.data[i] = 255; d.data[i + 1] = 255; d.data[i + 2] = 255
        d.data[i + 3] = Math.round(a * 255)
      }
      x.putImageData(d, 0, 0)
    }
    if (this.matteCache.size > 600) this.matteCache.clear() // techo de memoria
    this.matteCache.set(`m${idx}`, m)
    return m
  }

  /** Matte del in-between: cruce suave de los mattes de A y B según frac. */
  private matteBetween(pairIdx: number, frac: number): HTMLCanvasElement | null {
    const mA = this.matteOf(pairIdx)
    const mB = this.matteOf(pairIdx + 1)
    if (!mA) return mB
    if (!mB) return mA
    const out = document.createElement('canvas')
    out.width = mA.width; out.height = mA.height
    const x = out.getContext('2d')!
    x.globalAlpha = 1 - frac
    x.drawImage(mA, 0, 0)
    x.globalAlpha = frac
    x.drawImage(mB, 0, 0)
    x.globalAlpha = 1
    return out
  }

  /** RIFE: usa el caché del bake; si falta el punto pedido, nearest de la grilla. */
  private rifeBetween(i: number, frac: number, A: WorkFrame, B: WorkFrame): HTMLCanvasElement | null {
    const g = this.tier.grid
    const q = Math.round(frac * g)
    const hit = this.rifeCache.get(this.rifeKey(i, q))
    if (hit) return upToOutput(hit, outMaxPx)
    return upToOutput(frac < 0.5 ? A.c : B.c, outMaxPx)
  }

  // ---- construcción (extract + synth) ------------------------------------

  async build(clip: VideoClip, windowSeconds: number, opts: TwixtorOptions) {
    this.windowSeconds = windowSeconds
    const asset = mediaManager.assets.get(clip.assetId)
    if (!asset) { this.status = 'error'; this.error = 'Asset no encontrado'; return }
    const fx = clip.effects?.find(e => e.type === 'twixtor' && e.enabled) ?? null
    this.fps = sourceFpsOf(clip, fx)
    this.from = Math.max(0, clip.inPoint)
    this.to = clip.inPoint + Math.max(0.05, windowSeconds)

    const report = (phase: TwixtorProgress['phase'], p: number, msg: string) => {
      this.progress = p
      opts.onProgress?.({ phase, progress: p, message: msg })
    }

    try {
      // ---- 1) EXTRAER los frames de la ventana [from..to]
      const url = mediaManager.urlOf(clip.assetId)
      if (!url) throw new Error('La footage del clip no está cargada (mediaManager.urlOf)')
      let got = false

      // 1a) WebCodecs sin seeks (ideal para los clips RIFE cortos, ≤128 MB):
      // una sola pasada del archivo, sin posicionamientos.
      try {
        const res = await fetch(url)
        if (!res.ok) throw new Error(`fetch ${res.status}`)
        const blob = await res.blob()
        if (blob.size <= 128 * 1024 * 1024) {
          const collected = new Map<number, { c: HTMLCanvasElement; t: number }>()
          const dec = await decodeAllFrames(blob, (frame, time) => {
            if (this.disposed) return
            if (time < this.from - 0.004 || time > this.to + 0.004) return
            collected.set(Math.round(time * 1e6),
              { c: scaleToCanvas(frame as unknown as ImageBitmap, this.workDim, this.enhance), t: time })
          }, {
            isCancelled: () => !!opts.isCancelled?.() || this.disposed,
            onProgress: p => report('extract', Math.min(0.45, p * 0.45), `Extrayendo frames ${Math.round(p * 100)}%`),
          })
          if (this.disposed) return
          if (dec.count > 0 && collected.size >= 2) {
            const keys = [...collected.keys()].sort((a, b) => a - b)
            this.frames = keys.map(k => { const e = collected.get(k)!; return { c: e.c, luma: lumaThumb(e.c) } })
            this.times = keys.map(k => collected.get(k)!.t)
            if (dec.fps > 10 && dec.fps < 1001) this.fps = dec.fps
            got = true
          }
        }
      } catch (e) {
        if (e instanceof Error && e.message === 'Cancelled') throw e
        // contenedor no parseable o error de decodificador → camino por seeks
      }

      // 1b) Seeks exactos (fallback: igual que buildInterpSession del motor actual)
      if (!got) {
        if (this.disposed) return
        const el = await openVideo(url)
        try {
          const k0 = Math.max(0, Math.floor(this.from * this.fps + 1e-4))
          const k1 = Math.max(k0 + 1, Math.ceil(this.to * this.fps - 1e-4))
          const total = k1 - k0 + 1
          const step = Math.max(1, Math.ceil(total / MAX_WINDOW_FRAMES))
          const idx: number[] = []
          for (let k = k0; k <= k1; k += step) idx.push(k)
          const collected: WorkFrame[] = []
          for (let j = 0; j < idx.length; j++) {
            if (opts.isCancelled?.() || this.disposed) throw new Error('Cancelled')
            await mediaManager.seek(el, (idx[j] + 0.5) / this.fps, { exact: true, capMs: 4000 })
            const grab = document.createElement('canvas')
            const vw = el.videoWidth || 1280, vh = el.videoHeight || 720
            const sc = Math.min(1, this.workDim / Math.max(vw, vh))
            grab.width = Math.max(2, Math.round(vw * sc) & ~1)
            grab.height = Math.max(2, Math.round(vh * sc) & ~1)
            const g = grab.getContext('2d')!
            if (this.enhance) { try { g.filter = 'contrast(1.18) saturate(1.08) brightness(1.04)' } catch { /* viejo */ } }
            g.drawImage(el, 0, 0, grab.width, grab.height)
            g.filter = 'none'
            collected.push({ c: grab, luma: lumaThumb(grab) })
            if (j % 6 === 0) {
              report('extract', Math.min(0.45, 0.45 * (j + 1) / idx.length), `Extrayendo frames ${j + 1}/${idx.length}`)
            }
          }
          this.frames = collected
          this.times = idx.map(k => k / this.fps)
        } finally {
          el.removeAttribute('src'); el.load()
        }
      }
      if (this.disposed) return
      if (this.frames.length === 0) throw new Error('No se pudo decodificar la ventana del clip')
      if (this.frames.length < 2) {
        this.status = 'ready'; this.progress = 1
        report('ready', 1, 'Ventana demasiado corta para interpolar')
        emit('as-twixtor-ready', { clipId: this.clipId })
        return
      }

      // ---- 2) SINTETIZAR los in-betweens que pide el plan de retime
      this.status = 'synthesizing'
      report('synth', 0.45, `Sintetizando (${this.backend})`)
      await this.bake(clip, opts, report)
      if (this.disposed) return

      this.status = 'ready'; this.progress = 1
      report('ready', 1, `Twixtor Pro listo · ${this.backend} · ${this.frames.length} frames fuente`)
      emit('as-twixtor-ready', { clipId: this.clipId })
      // El playback limpia su cache y re-renderiza cuando una sesión interp
      // queda lista (mismo evento que usa el motor actual — additive).
      emit('as-interp-ready', { clipId: this.clipId, engine: 'twixtor-pro' })
    } catch (e) {
      if (e instanceof Error && e.message === 'Cancelled') { this.status = 'error'; this.error = 'cancelled'; return }
      this.status = 'error'
      this.error = e instanceof Error ? e.message : String(e)
      report('ready', 1, `Error: ${this.error}`)
    }
  }

  /** Hornea los slots de salida a 60/s con el plan de retime del clip. */
  private async bake(clip: VideoClip, opts: TwixtorOptions,
    report: (phase: TwixtorProgress['phase'], p: number, msg: string) => void) {
    const outFps = opts.outFps ?? 60
    const fx = clip.effects?.find(e => e.type === 'twixtor' && e.enabled) ?? null
    const plan = planRetime(clip, this.windowSeconds, outFps, fx)
    const jobs: { slot: number; st: number; pair: number; frac: number }[] = []
    for (let slot = 0; slot < plan.srcTimes.length; slot++) {
      const st = plan.srcTimes[slot]
      const i = this.pairIndexFor(st)
      const A = this.frames[i], B = this.frames[i + 1]
      if (!A || !B) continue
      let frac = (st - this.times[i]) / Math.max(1e-6, this.times[i + 1] - this.times[i])
      frac = Math.min(1, Math.max(0, frac))
      jobs.push({ slot, st, pair: i, frac })
    }

    if (this.backend === 'rife') {
      // agrupa por par: UNA llamada IPC por par (rife-ncnn-vulkan -n grid+1)
      const g = this.tier.grid
      const byPair = new Map<number, Set<number>>()
      for (const j of jobs) {
        if (isSceneCut(this.frames[j.pair].luma, this.frames[j.pair + 1].luma)) continue
        const q = Math.round(j.frac * g)
        if (q <= 0 || q >= g) continue // extremos = frame real
        let set = byPair.get(j.pair); if (!set) { set = new Set(); byPair.set(j.pair, set) }
        set.add(q)
      }
      let done = 0
      const totalQ = [...byPair.values()].reduce((a, s) => a + s.size, 0)
      for (const [pair, quants] of byPair) {
        if (opts.isCancelled?.() || this.disposed) return
        const A = this.frames[pair], B = this.frames[pair + 1]
        if (!A || !B) continue
        try {
          const results = await rifeSynthPair(A.c, B.c, [...quants], g)
          for (const [q, cv] of results) this.rifeCache.set(this.rifeKey(pair, q), cv)
        } catch { /* par fallido → fallback nearest en el paso 3 */ }
        done += quants.size
        report('synth', 0.45 + 0.5 * done / Math.max(1, totalQ),
          `RIFE ${done}/${totalQ} in-betweens`)
        await new Promise(r => setTimeout(r, 0))
      }
    } else if (this.backend === 'flow') {
      if (!this.flow) this.flow = new PairInterpolator(this.quality, this.workDim)
      const dual = this.dualWarpNeeded()
      // agrupa por par: el flujo se estima UNA vez por par y dirección
      const jobsByPair = new Map<number, { slot: number; frac: number }[]>()
      for (const j of jobs) {
        let l = jobsByPair.get(j.pair); if (!l) { l = []; jobsByPair.set(j.pair, l) }
        l.push({ slot: j.slot, frac: j.frac })
      }
      let done = 0
      for (const [pair, list] of jobsByPair) {
        if (opts.isCancelled?.() || this.disposed) return
        const A = this.frames[pair], B = this.frames[pair + 1]
        if (!A || !B) { done += list.length; continue }
        if (isSceneCut(A.luma, B.luma)) {
          // En el corte: frame real, o cruce suave si Smart Blend (como Twixtor)
          for (const e of list) {
            this.outCache.set(e.slot, this.smartBlend
              ? blendWeighted(A.c, B.c, e.frac, this.workDim)
              : (e.frac < 0.5 ? A.c : B.c))
          }
          done += list.length
        } else {
          const flip = !dual && this.forwardWarp // Warping Forward puro
          if (flip) this.flow.setPair(B.c, A.c)
          else this.flow.setPair(A.c, B.c)
          const base = new Map<number, HTMLCanvasElement>()
          for (const e of list) base.set(e.slot, this.flow.synth(flip ? 1 - e.frac : e.frac))
          let fwdFor: Map<number, HTMLCanvasElement> | null = null
          if (dual) {
            // Motion Weighted Blend / FG-BG: segunda dirección del warp
            this.flow.setPair(B.c, A.c)
            fwdFor = new Map<number, HTMLCanvasElement>()
            for (const e of list) fwdFor.set(e.slot, this.flow.synth(1 - e.frac))
          }
          for (const e of list) {
            const inv = base.get(e.slot)! // con dual, base SIEMPRE es Inverse
            this.outCache.set(e.slot, fwdFor
              ? this.combineWarps(inv, fwdFor.get(e.slot)!, pair, e.frac)
              : inv)
          }
          done += list.length
        }
        report('synth', 0.45 + 0.5 * Math.min(1, done / Math.max(1, jobs.length)),
          `Flujo óptico ${done}/${jobs.length}`)
        await new Promise(r => setTimeout(r, 0))
      }
    }

    // ---- 3) slots restantes: síntesis on-demand o frame real más cercano
    for (const j of jobs) {
      if (this.outCache.has(j.slot)) continue
      const A = this.frames[j.pair], B = this.frames[j.pair + 1]
      if (A && B) {
        const mid = this.makeInBetween(j.pair, j.frac, A, B)
        if (mid) { this.outCache.set(j.slot, mid); continue }
      }
      const f = j.frac < 0.5 ? A : B
      if (f) this.outCache.set(j.slot, upToOutput(f.c, outMaxPx))
    }

    // ---- 4) Motion blur de Twixtor (Shutter Angle; 180° = media fuente-frame)
    if (this.shut > 0) await this.applyShutter(plan, report)
  }

  /** Mezcla sub-muestras alrededor de cada slot (Twixtor: motion blur). */
  private async applyShutter(plan: RetimePlan,
    report: (phase: TwixtorProgress['phase'], p: number, msg: string) => void) {
    const taps = this.shut >= 180 ? 3 : 2
    const spread = (this.shut / 360) * plan.frameDur // segundos de fuente
    const keys = [...this.outCache.keys()]
    const blended = new Map<number, HTMLCanvasElement>()
    for (let n = 0; n < keys.length; n++) {
      if (this.disposed) return
      const slot = keys[n]
      const base = this.outCache.get(slot)
      if (!base) continue
      const st = plan.srcTimes[slot] ?? (this.from + slot * this.outStep())
      const c = document.createElement('canvas')
      const [bw, bh] = dims(base as HTMLCanvasElement | ImageBitmap)
      c.width = bw; c.height = bh
      const x = c.getContext('2d')!
      let drawn = 0
      for (let s = 0; s < taps; s++) {
        const u = s / (taps - 1) - 0.5
        const sub = this.synthAt(st + u * spread)
        if (!sub) continue
        x.globalAlpha = 1 / (drawn + 1)
        x.drawImage(sub as CanvasImageSource, 0, 0, c.width, c.height)
        drawn++
      }
      x.globalAlpha = 1
      if (drawn > 1) blended.set(slot, c)
      if (n % 16 === 0) {
        report('synth', 0.95, `Motion blur ${n}/${keys.length}`)
        await new Promise(r => setTimeout(r, 0))
      }
    }
    for (const [k, v] of blended) this.outCache.set(k, v)
  }
}

// ---------------------------------------------------------------------------
// API de construcción (misma ergonomía que buildInterpSession)
// ---------------------------------------------------------------------------

/** Elige backend: RIFE si la app de PC lo trae, si no flujo óptico GPU. */
export async function autoBackend(): Promise<TwixtorBackend> {
  try { return (await rifeAvailable()) ? 'rife' : 'flow' } catch { return 'flow' }
}

function twixtorFxOf(clip: VideoClip): EffectInstance | null {
  return clip.effects?.find(e => e.type === 'twixtor' && e.enabled) ?? null
}

/**
 * Construye la sesión Twixtor Pro para un clip de video.
 * `sourceDuration` = ventana de fuente a cubrir en segundos; `sampleFps` se
 * mantiene por compatibilidad con la firma de buildInterpSession (el módulo
 * usa el fps real del asset y el outFps de la comp para el bake).
 * Reemplaza 1:1 la llamada en TwixtorVectors (Inspector.tsx) y bakeTwixtor
 * (SpeedPanel.tsx) — misma firma, mismos 5 primeros parámetros.
 *
 * Los CONTROLES AE del efecto deciden el comportamiento:
 *   - Frame Interp "Motion Weighted Blend" (default) → RIFE (PC) / flujo GPU
 *   - Frame Interp "Blend" / "Nearest" → esos backends, igual que Twixtor
 *   - Motion Vectors Sloppy/Best/Ultra → calidad (si el caller no pasa quality)
 *   - Motion Sensitivity, Vector Detail → nivel y resolución del flujo
 *   - Motion Weighted Blend + Warping → mezcla de warp dual (Inverse/Forward)
 *   - Foreground/Background + Source Split → matte luma/alpha y composite
 *   - Shutter Angle, Image Prep, Smart Blend → leídos directamente del efecto.
 */
export async function buildTwixtorProSession(
  clip: VideoClip,
  sourceDuration: number,
  sampleFps: number,
  onProgress?: (p: TwixtorProgress) => void,
  quality?: InterpQuality,
  opts: TwixtorOptions = {},
): Promise<TwixtorSession> {
  void sampleFps
  const fx = twixtorFxOf(clip)
  // calidad: la que pasa el caller; si no, la de Motion Vectors (como AE)
  const order: InterpQuality[] = ['fast', 'balanced', 'quality']
  let qi = Math.max(0, order.indexOf(quality ?? (['fast', 'fast', 'balanced', 'quality'] as const)[Math.round(fx?.params.vectors ?? 2)]))
  // Motion Sensitivity (AE: bajo = menos píxeles moviéndose → menos warp;
  // alto = tracking agresivo): < 40 baja un nivel, ≥ 85 sube uno.
  const sens = Math.min(100, Math.max(0, fx ? (fx.params.motionSens ?? 70) : 70))
  if (sens < 40) qi = Math.max(0, qi - 1)
  else if (sens >= 85) qi = Math.min(2, qi + 1)
  const q: InterpQuality = order[qi]
  const tier = TWIXTOR_TIERS[q]
  // backend: explícito en opts > Frame Interp del efecto > auto (rife/flow)
  let backend: TwixtorBackend
  if (opts.backend && opts.backend !== 'auto') backend = opts.backend
  else {
    const fromInterp = backendFromFrameInterp(fx)
    backend = fromInterp ?? await autoBackend()
  }
  // resolución de trabajo = Vector Detail × Motion Sensitivity (clamped)
  const workDim = Math.min(2, Math.max(0.35, detailScale(fx) * sensitivityScale(fx)))
  const shutterDeg = opts.shutterDeg ?? (fx ? (fx.params.shutterAngle ?? 0) : 0)

  installTwixtorProHook()     // auto-instala (idempotente) — no requiere init externo
  registerTwixtorProControls()

  disposeTwixtorSession(clip.id)
  const s = new TwixtorSessionImpl(clip.id, backend, q, tier, workDim, fx)
  sessions.set(sessionKey(clip.id), s)
  void s.build(clip, sourceDuration, { ...opts, shutterDeg, onProgress })
  return s
}

// ---------------------------------------------------------------------------
// Restauración al abrir proyecto (los markers smoothInterp persistidos)
// ---------------------------------------------------------------------------

/** Misma selección que markedClips() del motor actual (interpolation.ts L1601). */
function scanMarkedClips(doc: ProjectDoc): { clip: VideoClip; m: NonNullable<VideoClip['smoothInterp']> }[] {
  const out: { clip: VideoClip; m: NonNullable<VideoClip['smoothInterp']> }[] = []
  const seen = new Set<string>()
  const scan = (clips: ProjectDoc['clips']) => {
    for (const c of clips) {
      if (c.kind !== 'video' || seen.has(c.id)) continue
      const m = (c as VideoClip).smoothInterp
      if (m && m.to > m.from) { seen.add(c.id); out.push({ clip: c as VideoClip, m }) }
    }
  }
  scan(doc.clips)
  for (const p of doc.precomps ?? []) scan(p.clips)
  return out
}

/**
 * Reconstruye las sesiones Twixtor Pro de los clips marcados (smoothInterp)
 * al abrir/recargar un proyecto. NO toca ensureInterpSessions del motor actual:
 * si ambas sesiones existen, la de Twixtor Pro tiene prioridad por el gancho.
 * Pensado para 1 línea additive en playback.ts (ver guía de integración).
 */
export function restoreTwixtorProSessions(doc: ProjectDoc, outFps?: number): void {
  installTwixtorProHook()
  registerTwixtorProControls()
  for (const { clip, m } of scanMarkedClips(doc)) {
    const cur = sessions.get(sessionKey(clip.id))
    if (cur && Math.abs(cur.from - m.from) < 1e-3 && Math.abs(cur.to - m.to) < 1e-3) continue
    void buildTwixtorProSession(clip, Math.max(0.1, m.to - m.from + 0.1), m.fps, undefined,
      m.quality ?? undefined, { outFps })
  }
}

/** ¿Este clip tiene el efecto Twixtor activo? */
export function hasTwixtorEffect(clip: Clip): boolean {
  return !!(clip.effects as EffectInstance[] | undefined)?.some(e => e.type === 'twixtor' && e.enabled)
}

// ---------------------------------------------------------------------------
// Limpieza: sesiones creadas desde el efecto Twixtor ("Analizar Motion Vectors")
// pertenecen a la capa que tiene el efecto. Si esa capa ya no existe o el efecto
// se borró / apagó, se liberan sus cuadros y el clip vuelve a mostrar el video
// original (antes quedaban servidos desde memoria aunque se borrara el efecto).
// ---------------------------------------------------------------------------
const owners = new Map<string, string>() // clip analizado → capa dueña del efecto

export function markTwixtorOwner(clipId: string, ownerLayerId: string) { owners.set(clipId, ownerLayerId) }

/** Libera las sesiones huérfanas; devuelve true si liberó alguna (para limpiar la caché). */
export function pruneTwixtorSessions(doc: ProjectDoc): boolean {
  if (!owners.size && !sessions.size) return false
  const layers = new Map<string, Clip>()
  for (const c of doc.clips) layers.set(c.id, c)
  for (const p of doc.precomps ?? []) for (const c of p.clips) layers.set(c.id, c)
  let freed = false
  // clip borrado del proyecto → sus cuadros ya no sirven (y no deben pisar al clip nuevo)
  for (const s of [...sessions.values()]) {
    if (!layers.has(s.clipId)) { disposeTwixtorSession(s.clipId); owners.delete(s.clipId); freed = true }
  }
  for (const [clipId, ownerId] of [...owners]) {
    const owner = layers.get(ownerId)
    const alive = !!owner && (owner.effects ?? []).some(e => e.type === 'twixtor' && e.enabled)
    if (alive) continue
    owners.delete(clipId)
    if (sessions.has(sessionKey(clipId))) { disposeTwixtorSession(clipId); freed = true }
  }
  return freed
}
