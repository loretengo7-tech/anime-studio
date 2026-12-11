/**
 * AE "Compositing Options › Effect Opacity" for every effect.
 *
 * Stored on the effect instance as the extra param `__opacity` (0..1, keyframable through
 * paramKeyframes like any other property). Absent = 100 %. Multi-pass effects (FX pack,
 * Sapphire-style, ColorASX) blend their output with their input; the built-in single-pass
 * effects fade their parameters toward the neutral default (same look as a blend for them).
 */
import type { EffectInstance } from './types'
import { evalKeyframeTrack } from './keyframes'

export const FX_OPACITY_KEY = '__opacity'

export function effectOpacity(fx: EffectInstance, time: number): number {
  const kf = fx.paramKeyframes?.[FX_OPACITY_KEY]
  let v: number | undefined = fx.params?.[FX_OPACITY_KEY]
  if (kf && kf.length) v = evalKeyframeTrack({ property: FX_OPACITY_KEY, keyframes: kf }, time, v ?? 1)
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v as number)) : 1
}

/** Blend pass: out = mix(input, effect, opacity). */
export const OPACITY_FS = `precision highp float; varying vec2 v_uv; uniform sampler2D u_tex; uniform sampler2D u_orig; uniform float u_op;
void main(){ gl_FragColor = mix(texture2D(u_orig, v_uv), texture2D(u_tex, v_uv), u_op); }`
