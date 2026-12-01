/**
 * ANIME STUDIO — shake presets.
 *
 * Every preset is the Camera Shake effect with an intensity envelope
 * (keyframes), and turns on the layer's motion blur so the jitter smears like
 * a real camera hit instead of jumping between sharp frames.
 */
import type { Clip, Keyframe, ProjectDoc } from './types'
import { uid } from './types'

export type ShakePreset = 'impact' | 'earthquake' | 'handheld' | 'beat'

export const SHAKE_PRESETS: Record<ShakePreset, { label: string; description: string }> = {
  impact: { label: 'Impact', description: 'A hard hit at the playhead that settles in ⅓ s' },
  earthquake: { label: 'Earthquake', description: 'Strong, constant rumble over the whole layer' },
  handheld: { label: 'Handheld', description: 'Subtle camera-in-hand drift' },
  beat: { label: 'Beat Shake', description: 'A hit on every detected beat inside the layer' },
}

const kf = (time: number, value: number, easing: Keyframe['easing'] = 'linear'): Keyframe => ({ id: uid('kf'), time, value, easing })

/**
 * Add a shake to `clip` (mutates the draft doc). `atComp` is the playhead in
 * comp time (used by Impact). Returns a short description, or an error.
 */
export function applyShakePreset(d: ProjectDoc, clip: Clip, preset: ShakePreset, atComp: number): { ok: true; detail: string } | { ok: false; error: string } {
  const local = Math.max(0, Math.min(clip.duration, atComp - clip.start))
  let params: Record<string, number>
  let intensity: Keyframe[] = []
  let detail = ''
  if (preset === 'impact') {
    params = { intensity: 0, frequency: 30, rotation: 3 }
    const t0 = Math.max(0, local - 0.001)
    intensity = [kf(Math.max(0, t0 - 0.02), 0, 'hold'), kf(t0, 40, 'expoOut'), kf(Math.min(clip.duration, t0 + 0.35), 0)]
    detail = `impact at ${atComp.toFixed(2)}s`
  } else if (preset === 'earthquake') {
    params = { intensity: 18, frequency: 9, rotation: 1.5 }
    detail = 'earthquake rumble'
  } else if (preset === 'handheld') {
    params = { intensity: 4, frequency: 2.5, rotation: 0.6 }
    detail = 'handheld drift'
  } else {
    const beats = (d.beats ?? []).map(b => b - clip.start).filter(b => b >= 0 && b <= clip.duration)
    if (!beats.length) return { ok: false, error: 'No beats inside this layer — run Beat Sync on the music first' }
    params = { intensity: 0, frequency: 28, rotation: 2 }
    intensity.push(kf(0, 0, 'hold'))
    for (const b of beats) {
      intensity.push(kf(Math.max(0, b - 0.001), 0, 'hold'), kf(b, 28, 'expoOut'), kf(Math.min(clip.duration, b + 0.2), 0, 'hold'))
    }
    intensity.sort((a, b) => a.time - b.time)
    detail = `${beats.length} beat hits`
  }
  clip.effects = clip.effects.filter(e => e.type !== 'camera_shake')
  clip.effects.push({ id: uid('fx'), type: 'camera_shake', enabled: true, params, paramKeyframes: intensity.length ? { intensity } : {} })
  if (clip.kind !== 'audio') {
    clip.motionBlur = true
    d.composition.motionBlur = true
  }
  return { ok: true, detail }
}
