/**
 * ANIME STUDIO — Plantilla IA v2 · velocidad y Twixtor por escena
 *
 * directReplace dejaba TODOS los clips al 100 % ("el Twixtor lo hacés vos").
 * El tempo es una de las cosas más perceptibles de un edit: este módulo aplica
 * la velocidad MEDIDA del template (a.speed: rampas y cámara lenta) más la
 * elección de la IA (spec.velocity) al clip del usuario, con la misma
 * convención de presupuesto de fuente que fillTemplate
 * (need = duración × sourceFactor) y Twixtor suave (smoothInterp del motor)
 * cuando la velocidad baja de 82 %.
 */
import type { Clip, VideoClip } from '../../engine/types'
import { generateVelocityPreset } from '../../engine/speed'
import { shotVelocity } from '../editTemplate'
import type { EditAnalysis, TemplateSpec } from '../editTemplate'

export interface VelocityPlan {
  preset: string
  intensity: number
  /** velocidad constante del clip (cámara lenta medida del template) */
  baseSpeed?: number
  /** true → activar smoothInterp (Twixtor del motor) */
  twixtor: boolean
  /** segundos de fuente por segundo de timeline (convención fillTemplate: baseSpeed ?? 1.6 si rampa) */
  sourceFactor: number
  note: string
}

/**
 * Plan de velocidad de la escena k: rampa medida (refAnalysis.speed) con prioridad
 * sobre la elección de la IA, receta del editor (cámara lenta decelerando) cuando el
 * footage del template va en cámara súper lenta, y Twixtor cuando va por debajo de 82 %.
 */
export function planVelocity(a: EditAnalysis, k: number, seg: TemplateSpec['segments'][number] | undefined): VelocityPlan {
  const v = shotVelocity(seg, a, k)
  const base = v.baseSpeed
  const factor = base ?? (v.preset !== 'none' ? 1.6 : 1)
  const twixtor = (base != null && base < 0.82) || v.preset === 'twixtor_slow' || v.preset === 'smooth_slow'
  const note = base != null && base < 1
    ? `cámara lenta medida ${(base * 100).toFixed(0)} %`
    : v.preset !== 'none' ? `rampa ${v.preset}` : '100 %'
  return {
    preset: v.preset,
    intensity: v.intensity,
    ...(base != null ? { baseSpeed: base } : {}),
    twixtor,
    sourceFactor: factor,
    note,
  }
}

/**
 * Aplica el plan a la capa (speed + timeRemap + smoothInterp). Devuelve notas
 * para el log del panel. Mutación directa, sin operaciones del assistant: la
 * semántica de timeRemap es idéntica a la operación apply_velocity_preset
 * (used = duration × speed efectivo; el speed constante queda como fallback y
 * el motor lo ignora cuando hay remap).
 */
export function applyVelocity(layer: Clip, plan: VelocityPlan, fps: number): string[] {
  if (layer.kind !== 'video') return []
  const v = layer as Clip & VideoClip
  const notes: string[] = []
  if (plan.baseSpeed != null && plan.baseSpeed !== 1) {
    v.speed = +plan.baseSpeed.toFixed(3)
    notes.push(`velocidad ${(plan.baseSpeed * 100).toFixed(0)} %`)
  }
  if (plan.preset !== 'none') {
    const used = v.duration * (v.timeRemap ? v.timeRemap.sourceDuration / Math.max(1e-6, v.duration) : (v.speed ?? 1))
    v.timeRemap = generateVelocityPreset(plan.preset, Math.max(0.1, used), plan.intensity)
    notes.push(`rampa ${plan.preset}`)
  }
  if (plan.twixtor) {
    // ventana de fuente realmente consumida a la velocidad final (remap primero si existe)
    const used = v.timeRemap
      ? v.timeRemap.sourceDuration
      : v.duration * (v.speed ?? 1)
    if (used > 2 / Math.max(1, fps)) {
      v.smoothInterp = { from: v.inPoint, to: v.inPoint + used, fps: Math.max(12, Math.round(fps) || 30), quality: 'balanced' }
      notes.push('Twixtor suave activado')
    }
  }
  return notes
}
