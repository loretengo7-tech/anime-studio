/**
 * ANIME STUDIO — "Sapphire & BCC FX" shared plumbing for the premium pack.
 *
 * Same pass system as fxpack.ts (fragment passes on the layer texture, pooled
 * FBOs). This file only holds the shared shader header, param helpers and the
 * blur pair builder; the effects live in sapphirePack.ts / sapphirePack2.ts.
 */
import type { EffectDef } from './types'

/** Same shapes as fxpack's internal Pass / PackEffect (structural, no import cycle). */
export type SxSrc = 'orig' | 'prev' | 'matte' | 'hist' | number
export interface SxPass {
  fs: string
  scale?: number
  input?: SxSrc
  aux?: SxSrc
  dir?: [number, number]
  radius?: (p: Record<string, number>) => number
}
export interface SxEffect {
  def: EffectDef; passes: SxPass[]; history?: boolean
  /** Optional: bind extra textures/uniforms for a pass (units 3-5 are free). */
  bind?: (gl: WebGLRenderingContext, loc: (name: string) => WebGLUniformLocation | null, params: Record<string, number>) => void
}

export const P = (key: string, label: string, min: number, max: number, step: number, def: number, choices?: string[]) =>
  ({ key, label, min, max, step, default: def, uniform: key, ...(choices ? { choices } : {}) })

export const CTR = [P('cx', 'Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Center Y', -0.5, 1.5, 0.001, 0.5)]
export const MIXP = P('mix', 'Mix with Original', 0, 1, 0.01, 1)

/** fxpack's HEAD (u_tex / u_orig / u_aux / u_res / u_time / u_dir / u_radius, luma, hsv2rgb, hash, T). */
export const SH = `
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform sampler2D u_orig;
uniform sampler2D u_aux;
uniform vec2 u_res;
uniform float u_time;
uniform vec2 u_dir;
uniform float u_radius;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 hsv2rgb(vec3 c) { vec3 p = abs(fract(c.xxx + vec3(0.0, 2.0/3.0, 1.0/3.0)) * 6.0 - 3.0); return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec4 T(sampler2D s, vec2 uv) { return texture2D(s, clamp(uv, vec2(0.0005), vec2(0.9995))); }
vec3 rgb2hsv(vec3 c) { vec4 K = vec4(0.0, -1.0/3.0, 2.0/3.0, -1.0); vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g)); vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r)); float d = q.x - min(q.w, q.y); return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1e-10)), d / max(q.x + 1e-10, 1e-10), q.x); }
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y); }
float fbm(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * vn(p); p = p * 2.03 + vec2(1.7, 4.3); a *= 0.5; } return s; }
vec2 rot2(vec2 q, float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c) * q; }
`

/** Final "mix with original" line for effects that keep o = T(u_orig, v_uv) and a computed c. */
export const OUTM = 'gl_FragColor = vec4(mix(o.rgb, clamp(c, 0.0, 1.0), u_p_mix), o.a);'

/** Separable gaussian pass (radius in comp px, u_dir set per pass by the runner). */
export const SGB = SH + `
void main() {
  vec2 px = 1.0 / u_res;
  vec4 acc = vec4(0.0); float ws = 0.0;
  for (int i = -7; i <= 7; i++) {
    float fi = float(i);
    float w = exp(-fi * fi / 18.0);
    acc += T(u_tex, v_uv + u_dir * fi * (u_radius / 7.0) * px) * w;
    ws += w;
  }
  gl_FragColor = acc / ws;
}`
/** Two separable blur passes (H then V) with a param-driven radius. */
export const blur2 = (scale: number, radius: (p: Record<string, number>) => number): SxPass[] => [
  { fs: SGB, scale, dir: [1, 0], radius },
  { fs: SGB, scale, dir: [0, 1], radius },
]

/** Single-pass effect on the layer source. */
export const X = (type: string, name: string, category: EffectDef['category'], description: string, params: ReturnType<typeof P>[], fs: string, heavy = false): SxEffect =>
  ({ def: { type, name, category, description, params, ...(heavy ? { heavy: true } : {}) }, passes: [{ input: 'orig', fs: SH + fs }] })
