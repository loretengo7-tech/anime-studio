/**
 * ANIME STUDIO — ColorASX: professional colour grading (primaries, curves, hue curves).
 *
 * Self-contained pack: three GPU effects that run through the same pass runner
 * as the Sapphire pack (sapphireRuntime.ts). Nothing else in the engine changes;
 * with the effects off or absent, rendering is identical to before.
 *
 *  - casx_primaries : Lift / Gamma / Gain / Offset wheels + primary controls
 *  - casx_curves    : Custom curves (Master / R / G / B, 5 points each)
 *  - casx_huecurves : Hue vs Hue / Hue vs Sat / Hue vs Lum (6 vectors)
 */
import type { EffectDef } from './types'
import { P, MIXP, SH, type SxEffect } from './sfxShared'
import { getLutSync, ensureLut } from './lutLibrary'

export const CASX_PACK = 'ColorASX'
export const CASX_WHEELS = ['lift', 'gamma', 'gain', 'offset'] as const
export const CASX_CURVE_CH = ['m', 'r', 'g', 'b'] as const
export const CASX_CURVE_X = [0, 0.25, 0.5, 0.75, 1]
/** Hue vectors: red, yellow, green, cyan, blue, magenta. */
export const CASX_HUES = ['Red', 'Yellow', 'Green', 'Cyan', 'Blue', 'Magenta']
export const CASX_HUE_MODES = [
  { key: 'hh', label: 'Hue vs Hue' },
  { key: 'hs', label: 'Hue vs Sat' },
  { key: 'hl', label: 'Hue vs Lum' },
] as const

const wheelParams = CASX_WHEELS.flatMap(w => [
  P(`${w}_r`, `${w} R`, -1, 1, 0.001, 0), P(`${w}_g`, `${w} G`, -1, 1, 0.001, 0),
  P(`${w}_b`, `${w} B`, -1, 1, 0.001, 0), P(`${w}_y`, `${w} Master`, -1, 1, 0.001, 0),
])

const PRIMARIES_FS = SH + `
uniform float u_p_lift_r,u_p_lift_g,u_p_lift_b,u_p_lift_y;
uniform float u_p_gamma_r,u_p_gamma_g,u_p_gamma_b,u_p_gamma_y;
uniform float u_p_gain_r,u_p_gain_g,u_p_gain_b,u_p_gain_y;
uniform float u_p_offset_r,u_p_offset_g,u_p_offset_b,u_p_offset_y;
uniform float u_p_temp,u_p_tint,u_p_contrast,u_p_pivot,u_p_sat,u_p_hue,u_p_lummix,u_p_boost,u_p_shadows,u_p_highlights,u_p_mix;
void main(){
  vec4 o = T(u_orig, v_uv);
  vec3 c = o.a > 0.0 ? o.rgb / o.a : o.rgb;
  float y0 = luma(c);
  // Offset (whole range)
  c += (vec3(u_p_offset_r,u_p_offset_g,u_p_offset_b) * 0.5 + u_p_offset_y) * 0.25;
  // Lift (shadows, pinned at white)
  vec3 L = (vec3(u_p_lift_r,u_p_lift_g,u_p_lift_b) * 0.5 + u_p_lift_y) * 0.5;
  c = c + L * (1.0 - c);
  // Gain (highlights, pinned at black)
  vec3 G = 1.0 + vec3(u_p_gain_r,u_p_gain_g,u_p_gain_b) * 0.5 + u_p_gain_y;
  c = c * max(G, vec3(0.0));
  // Gamma (midtones)
  vec3 Gm = vec3(u_p_gamma_r,u_p_gamma_g,u_p_gamma_b) * 0.5 + u_p_gamma_y;
  c = pow(max(c, vec3(0.0)), exp(-Gm * 1.2));
  // Temperature / tint (white balance)
  c *= vec3(1.0 + u_p_temp * 0.25, 1.0 - u_p_tint * 0.12, 1.0 - u_p_temp * 0.25);
  c.rb *= 1.0 + u_p_tint * 0.08;
  // Shadows / highlights recovery
  float yl = luma(c);
  c += u_p_shadows * 0.35 * (1.0 - smoothstep(0.0, 0.5, yl)) * (1.0 - yl);
  c += u_p_highlights * 0.35 * smoothstep(0.5, 1.0, yl) * yl;
  // Contrast around pivot
  c = (c - u_p_pivot) * (1.0 + u_p_contrast) + u_p_pivot;
  // Hue rotation
  if (abs(u_p_hue) > 0.0001) { vec3 h = rgb2hsv(max(c, vec3(0.0))); h.x = fract(h.x + u_p_hue / 360.0); c = hsv2rgb(h); }
  // Saturation with luminance mix (0 = keep luma, 1 = keep value)
  float ya = luma(c);
  float yk = mix(ya, max(max(c.r, c.g), c.b), 0.0);
  vec3 sc = mix(vec3(yk), c, u_p_sat);
  c = mix(sc, sc * (ya / max(luma(sc), 1e-4)), u_p_lummix);
  // Colour boost (vibrance on low-saturation pixels)
  float mx = max(max(c.r,c.g),c.b), mn = min(min(c.r,c.g),c.b);
  float s = mx - mn;
  c = mix(vec3(luma(c)), c, 1.0 + u_p_boost * (1.0 - clamp(s * 2.0, 0.0, 1.0)));
  c = clamp(c, 0.0, 1.0);
  vec3 base = o.a > 0.0 ? o.rgb / o.a : o.rgb;
  vec3 outc = mix(base, c, u_p_mix);
  gl_FragColor = vec4(outc * o.a, o.a);
}`

const CR = `
float cr(float p0,float p1,float p2,float p3,float t){ return 0.5*((2.0*p1)+(-p0+p2)*t+(2.0*p0-5.0*p1+4.0*p2-p3)*t*t+(-p0+3.0*p1-3.0*p2+p3)*t*t*t); }
float curve5(float x,float a,float b,float c,float d,float e){
  x = clamp(x, 0.0, 1.0); float s = x * 4.0;
  if (s < 1.0) return cr(2.0*a-b, a, b, c, s);
  if (s < 2.0) return cr(a, b, c, d, s - 1.0);
  if (s < 3.0) return cr(b, c, d, e, s - 2.0);
  return cr(c, d, e, 2.0*e-d, min(s - 3.0, 1.0));
}`

const curveParams = CASX_CURVE_CH.flatMap(ch => CASX_CURVE_X.map((x, i) => P(`${ch}${i}`, `${ch.toUpperCase()} ${Math.round(x * 100)}%`, 0, 1, 0.001, x)))
const CURVES_FS = SH + `
uniform float ${curveParams.map(p => `u_p_${p.key}`).join(',')},u_p_mix;
` + CR + `
void main(){
  vec4 o = T(u_orig, v_uv);
  vec3 c = o.a > 0.0 ? o.rgb / o.a : o.rgb;
  vec3 r = vec3(curve5(c.r,u_p_r0,u_p_r1,u_p_r2,u_p_r3,u_p_r4), curve5(c.g,u_p_g0,u_p_g1,u_p_g2,u_p_g3,u_p_g4), curve5(c.b,u_p_b0,u_p_b1,u_p_b2,u_p_b3,u_p_b4));
  r = vec3(curve5(r.r,u_p_m0,u_p_m1,u_p_m2,u_p_m3,u_p_m4), curve5(r.g,u_p_m0,u_p_m1,u_p_m2,u_p_m3,u_p_m4), curve5(r.b,u_p_m0,u_p_m1,u_p_m2,u_p_m3,u_p_m4));
  vec3 base = o.a > 0.0 ? o.rgb / o.a : o.rgb;
  gl_FragColor = vec4(mix(base, clamp(r, 0.0, 1.0), u_p_mix) * o.a, o.a);
}`

const hueParams = [
  ...CASX_HUES.map((h, i) => P(`hh${i}`, `Hue vs Hue ${h} (deg)`, -60, 60, 0.1, 0)),
  ...CASX_HUES.map((h, i) => P(`hs${i}`, `Hue vs Sat ${h}`, -1, 1, 0.001, 0)),
  ...CASX_HUES.map((h, i) => P(`hl${i}`, `Hue vs Lum ${h}`, -1, 1, 0.001, 0)),
]
const hueFn = (k: string) => `float ${k}At(float h){
  float s = fract(h) * 6.0; float t = fract(s); float i = floor(s);
  float a = ${k}k(i - 1.0), b = ${k}k(i), c = ${k}k(i + 1.0), d = ${k}k(i + 2.0);
  return cr(a, b, c, d, t);
}`
const hueKnot = (k: string) => `float ${k}k(float i){ i = mod(i, 6.0);
  if (i < 0.5) return u_p_${k}0; if (i < 1.5) return u_p_${k}1; if (i < 2.5) return u_p_${k}2;
  if (i < 3.5) return u_p_${k}3; if (i < 4.5) return u_p_${k}4; return u_p_${k}5; }`
const HUE_FS = SH + `
uniform float ${hueParams.map(p => `u_p_${p.key}`).join(',')},u_p_mix;
float cr(float p0,float p1,float p2,float p3,float t){ return 0.5*((2.0*p1)+(-p0+p2)*t+(2.0*p0-5.0*p1+4.0*p2-p3)*t*t+(-p0+3.0*p1-3.0*p2+p3)*t*t*t); }
${['hh', 'hs', 'hl'].map(hueKnot).join('\n')}
${['hh', 'hs', 'hl'].map(hueFn).join('\n')}
void main(){
  vec4 o = T(u_orig, v_uv);
  vec3 base = o.a > 0.0 ? o.rgb / o.a : o.rgb;
  vec3 h = rgb2hsv(clamp(base, 0.0, 1.0));
  float w = smoothstep(0.02, 0.2, h.y); // greys are left alone
  float y0 = luma(base);
  h.x = fract(h.x + hhAt(h.x) / 360.0 * w + 1.0);
  h.y = clamp(h.y * (1.0 + hsAt(h.x) * w), 0.0, 1.0);
  vec3 c = hsv2rgb(h);
  float dl = hlAt(h.x) * w * 0.5;
  c = clamp(c + dl * (dl > 0.0 ? (1.0 - c) : c), 0.0, 1.0);
  gl_FragColor = vec4(mix(base, c, u_p_mix) * o.a, o.a);
}`

const def = (type: string, name: string, description: string, params: EffectDef['params']): EffectDef =>
  ({ type, name, category: 'color', description, params, pack: CASX_PACK })

export const COLORASX_FX: SxEffect[] = [
  {
    def: def('casx_primaries', 'ColorASX Primaries',
      'Corrección primaria profesional: ruedas Lift / Gamma / Gain / Offset, temperatura, tinte, contraste con pivote, saturación, hue, color boost, sombras y altas luces.', [
        ...wheelParams,
        P('temp', 'Temperature', -1, 1, 0.001, 0), P('tint', 'Tint', -1, 1, 0.001, 0),
        P('contrast', 'Contrast', -1, 1, 0.001, 0), P('pivot', 'Pivot', 0, 1, 0.001, 0.435),
        P('sat', 'Saturation', 0, 2, 0.001, 1), P('hue', 'Hue (deg)', -180, 180, 0.1, 0),
        P('lummix', 'Lum Mix', 0, 1, 0.001, 1), P('boost', 'Color Boost', -1, 1, 0.001, 0),
        P('shadows', 'Shadows', -1, 1, 0.001, 0), P('highlights', 'Highlights', -1, 1, 0.001, 0),
        MIXP,
      ]),
    passes: [{ input: 'orig', fs: PRIMARIES_FS }],
  },
  {
    def: def('casx_curves', 'ColorASX Curves',
      'Curvas personalizadas Master / R / G / B con 5 puntos por canal (interpolación suave).', [...curveParams, MIXP]),
    passes: [{ input: 'orig', fs: CURVES_FS }],
  },
  {
    def: def('casx_huecurves', 'ColorASX Hue Curves',
      'Curvas Hue vs Hue, Hue vs Sat y Hue vs Lum sobre 6 vectores de color (rojo, amarillo, verde, cian, azul, magenta).', [...hueParams, MIXP]),
    passes: [{ input: 'orig', fs: HUE_FS }],
  },
]

/** Hue angle (0..1) + distance (0..1) on a wheel → zero-sum RGB offset (-1..1). */
export function wheelToRgb(angle: number, dist: number): [number, number, number] {
  const a = angle * Math.PI * 2
  const r = Math.cos(a), g = Math.cos(a - (2 * Math.PI) / 3), b = Math.cos(a + (2 * Math.PI) / 3)
  return [r * dist, g * dist, b * dist]
}
/** Inverse of wheelToRgb (for drawing the puck). */
export function rgbToWheel(r: number, g: number, b: number): { x: number; y: number } {
  // project onto the 2D chroma plane
  const x = r - 0.5 * g - 0.5 * b
  const y = (Math.sqrt(3) / 2) * (g - b)
  return { x: x / 1.5, y: y / 1.5 }
}

// ---------------------------------------------------------------- Per-clip LUT (phase 3)
/**
 * Effect params are numbers, so the LUT library id ('lut_<hash36>_<len36>') is
 * stored as two exact integers (lutH, lutL) and rebuilt here.
 */
export function lutIdToParams(id: string): { lutH: number; lutL: number } | null {
  const m = /^lut_([0-9a-z]+)_([0-9a-z]+)$/.exec(id)
  return m ? { lutH: parseInt(m[1], 36), lutL: parseInt(m[2], 36) } : null
}
export function paramsToLutId(p: Record<string, number>): string | null {
  const h = Math.round(p.lutH ?? 0), l = Math.round(p.lutL ?? 0)
  return l > 0 ? `lut_${h.toString(36)}_${l.toString(36)}` : null
}

/** Parse a 3D .cube into the tiled atlas the shader reads (width n*n, height n). */
export function cubeToAtlas(text: string): { size: number; pixels: Uint8Array } | null {
  let size = 0
  const data: number[] = []
  let dmin = [0, 0, 0], dmax = [1, 1, 1]
  for (const raw of text.split('\n')) {
    const l = raw.trim()
    if (!l || l.startsWith('#')) continue
    const sz = /^LUT_3D_SIZE\s+(\d+)/.exec(l); if (sz) { size = +sz[1]; continue }
    const dn = /^DOMAIN_MIN\s+(\S+)\s+(\S+)\s+(\S+)/.exec(l); if (dn) { dmin = [+dn[1], +dn[2], +dn[3]]; continue }
    const dx = /^DOMAIN_MAX\s+(\S+)\s+(\S+)\s+(\S+)/.exec(l); if (dx) { dmax = [+dx[1], +dx[2], +dx[3]]; continue }
    if (/^[A-Za-z_]/.test(l)) continue
    const v = l.split(/\s+/).map(Number)
    if (v.length >= 3 && v.every(Number.isFinite)) data.push(v[0], v[1], v[2])
  }
  if (size < 2 || size > 128 || data.length < size * size * size * 3) return null
  const w = size * size, px = new Uint8Array(w * size * 4)
  const n = (x: number, k: number) => Math.round(Math.max(0, Math.min(1, (x - dmin[k]) / ((dmax[k] - dmin[k]) || 1))) * 255)
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const si = (b * size * size + g * size + r) * 3
    const di = (g * w + b * size + r) * 4
    px[di] = n(data[si], 0); px[di + 1] = n(data[si + 1], 1); px[di + 2] = n(data[si + 2], 2); px[di + 3] = 255
  }
  return { size, pixels: px }
}

const lutTextures = new WeakMap<WebGLRenderingContext, Map<string, { tex: WebGLTexture; size: number }>>()
function lutTexture(gl: WebGLRenderingContext, id: string): { tex: WebGLTexture; size: number } | null {
  let cache = lutTextures.get(gl)
  if (!cache) { cache = new Map(); lutTextures.set(gl, cache) }
  const hit = cache.get(id)
  if (hit) return hit
  const cube = getLutSync(id) // async load on a miss; the preview re-renders when it arrives
  if (!cube) return null
  const atlas = cubeToAtlas(cube)
  if (!atlas) return null
  const tex = gl.createTexture()!
  gl.activeTexture(gl.TEXTURE5)
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, atlas.size * atlas.size, atlas.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, atlas.pixels)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  const e = { tex, size: atlas.size }
  cache.set(id, e)
  if (cache.size > 16) { const [k0, old] = cache.entries().next().value!; gl.deleteTexture(old.tex); cache.delete(k0) }
  return e
}

/** Exporter: make sure every per-clip LUT is in memory before the first frame. */
export async function ensureClipLuts(doc: unknown): Promise<void> {
  const ids = new Set<string>()
  const walk = (x: unknown) => {
    if (Array.isArray(x)) { x.forEach(walk); return }
    if (!x || typeof x !== 'object') return
    const o = x as Record<string, unknown>
    if (o.type === 'casx_lut' && o.params && typeof o.params === 'object') { const id = paramsToLutId(o.params as Record<string, number>); if (id) ids.add(id) }
    Object.values(o).forEach(walk)
  }
  walk(doc)
  await Promise.all([...ids].map(id => ensureLut(id)))
}

const LUT_FS = SH + `
uniform float u_p_mix, u_lutSize;
uniform sampler2D u_lutTex;
vec3 lut(vec3 c){
  float n = u_lutSize;
  float b = clamp(c.b, 0.0, 1.0) * (n - 1.0);
  float t0 = floor(b), f = b - t0, t1 = min(t0 + 1.0, n - 1.0);
  float x = clamp(c.r, 0.0, 1.0) * (n - 1.0) + 0.5, y = (clamp(c.g, 0.0, 1.0) * (n - 1.0) + 0.5) / n;
  vec3 s0 = texture2D(u_lutTex, vec2((t0 * n + x) / (n * n), y)).rgb;
  vec3 s1 = texture2D(u_lutTex, vec2((t1 * n + x) / (n * n), y)).rgb;
  return mix(s0, s1, f);
}
void main(){
  vec4 o = T(u_orig, v_uv);
  if (u_lutSize < 1.5) { gl_FragColor = o; return; }
  vec3 base = o.a > 0.0 ? o.rgb / o.a : o.rgb;
  gl_FragColor = vec4(mix(base, lut(base), u_p_mix) * o.a, o.a);
}`

COLORASX_FX.push({
  def: def('casx_lut', 'ColorASX LUT',
    'Aplica un LUT 3D (.cube) solo a este clip, con intensidad ajustable. Úsalo después de las primarias / curvas como en un nodo de DaVinci.', [
      P('lutH', 'LUT id A (interno)', 0, 4294967295, 1, 0), P('lutL', 'LUT id B (interno)', 0, 1e9, 1, 0),
      P('mix', 'Intensity', 0, 1, 0.01, 1),
    ]),
  passes: [{ input: 'orig', fs: LUT_FS }],
  bind: (gl, loc, params) => {
    const id = paramsToLutId(params)
    const t = id ? lutTexture(gl, id) : null
    gl.activeTexture(gl.TEXTURE5)
    gl.bindTexture(gl.TEXTURE_2D, t ? t.tex : null)
    gl.uniform1i(loc('u_lutTex'), 5)
    gl.uniform1f(loc('u_lutSize'), t ? t.size : 0)
  },
})
