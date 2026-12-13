/**
 * ANIME STUDIO — "Studio FX" pack: multi-pass GPU effects in the spirit of the
 * big third-party AE suites (glows, light rays, flares, glitch, shockwaves…).
 *
 * Each effect is a small chain of fragment passes run on the LAYER texture
 * before the main compositor program draws it, so effects can sample freely
 * (multi-pass blurs, ring samples, displacement). Passes render into pooled
 * FBOs at a fraction of the source resolution where quality allows.
 */
import { effectOpacity, OPACITY_FS } from './effectOpacity'
import type { EffectDef, EffectInstance } from './types'
import { evalEffectParam } from './keyframes'

// number = output of pass N; 'matte' = AI cut-out matte; 'hist' = this layer's input one frame earlier
type Src = 'orig' | 'prev' | 'matte' | 'hist' | number
interface Pass { fs: string; scale?: number; input?: Src; aux?: Src; dir?: [number, number]; radius?: (p: Record<string, number>) => number }
/** `history`: the effect reads the previous frame of its input ('hist'), kept per layer. */
interface PackEffect { def: EffectDef; passes: Pass[]; history?: boolean }

const P = (key: string, label: string, min: number, max: number, step: number, def: number) => ({ key, label, min, max, step, default: def, uniform: key })

const HEAD = `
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
`
const BLUR = HEAD + `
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
// separable min/max (erode/dilate) for matte morphology
const MORPH = (op: string) => HEAD + `
void main() {
  vec2 px = 1.0 / u_res;
  float v = T(u_tex, v_uv).r;
  if (u_radius > 0.01) for (int i = -8; i <= 8; i++) {
    float s = T(u_tex, v_uv + u_dir * float(i) * (u_radius / 8.0) * px).r;
    v = ${op}(v, s);
  }
  gl_FragColor = vec4(vec3(v), 1.0);
}`
const MORPH_MAX = MORPH('max'), MORPH_MIN = MORPH('min')
const blurPair = (scale: number, radius: (p: Record<string, number>) => number): Pass[] => [
  { fs: BLUR, scale, dir: [1, 0], radius },
  { fs: BLUR, scale, dir: [0, 1], radius },
]

// ------------------------------------------------------------- RSMB-style pixel motion blur
// Motion of every pixel between the previous frame and this one (optical flow: block
// matching at 1/16 res, then two Lucas-Kanade refinements at 1/4 res), then a blur along
// that motion, centred on the frame like a real shutter. Flow is stored in full-res px:
// rg = 0.5 + d / 256 (±128 px), where hist(x + d) ≈ cur(x), i.e. the content moved by -d.
const RSMB_PACK = HEAD + `
void main(){
  vec2 fp = 1.0 / u_res; float a = 0.0, b = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec2 uv = v_uv + ((vec2(float(i), float(j)) + 0.5) / 4.0 - 0.5) * fp;
    a += luma(T(u_orig, uv).rgb); b += luma(T(u_aux, uv).rgb);
  }
  gl_FragColor = vec4(a / 16.0, b / 16.0, 0.0, 1.0);
}`
const RSMB_MATCH = HEAD + `
void main(){
  vec2 px = 1.0 / u_res; float best = 1e9; vec2 bd = vec2(0.0);
  for (int dy = -5; dy <= 5; dy++) for (int dx = -5; dx <= 5; dx++) {
    vec2 d = vec2(float(dx), float(dy)); float s = 0.0;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec2 q = v_uv + vec2(float(i), float(j)) * px;
      s += abs(T(u_tex, q).r - T(u_tex, q + d * px).g);
    }
    s += 0.004 * dot(d, d); // still wins a tie (flat areas, noise)
    if (s < best) { best = s; bd = d; }
  }
  gl_FragColor = vec4(clamp(0.5 + bd / u_dir.x / 256.0, 0.0, 1.0), 0.0, 1.0);
}`
const RSMB_LK = HEAD + `
void main(){
  float sc = u_dir.x; vec2 px = 1.0 / u_res;
  vec2 d0 = (T(u_aux, v_uv).rg - 0.5) * 256.0 * sc;
  float a11 = 1e-4, a12 = 0.0, a22 = 1e-4, b1 = 0.0, b2 = 0.0;
  for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
    vec2 q = v_uv + vec2(float(i), float(j)) * px, qh = q + d0 * px;
    float hx = (T(u_tex, qh + vec2(px.x, 0.0)).g - T(u_tex, qh - vec2(px.x, 0.0)).g) * 0.5;
    float hy = (T(u_tex, qh + vec2(0.0, px.y)).g - T(u_tex, qh - vec2(0.0, px.y)).g) * 0.5;
    float e = T(u_tex, q).r - T(u_tex, qh).g;
    a11 += hx * hx; a12 += hx * hy; a22 += hy * hy; b1 += hx * e; b2 += hy * e;
  }
  float det = a11 * a22 - a12 * a12;
  vec2 dd = clamp(vec2(a22 * b1 - a12 * b2, a11 * b2 - a12 * b1) / max(det, 1e-12), -2.0, 2.0);
  gl_FragColor = vec4(clamp(0.5 + (d0 + dd) / sc / 256.0, 0.0, 1.0), 0.0, 1.0);
}`
const RSMB_BLUR = HEAD + `
uniform float u_p_amount, u_p_samples, u_p_sensitivity, u_p_maxblur;
void main(){
  vec2 px = 1.0 / u_res;
  vec2 m = -(T(u_aux, v_uv).rg - 0.5) * 256.0 * u_p_amount;
  float L = length(m);
  // motion sensitivity: grain / tiny jitter is not smeared
  float thr = (100.0 - u_p_sensitivity) * 0.04;
  vec4 o = T(u_orig, v_uv);
  if (L <= thr) { gl_FragColor = o; return; }
  if (L > u_p_maxblur) m *= u_p_maxblur / L;
  m *= smoothstep(thr, thr + 2.0, L);
  vec4 acc = vec4(0.0); float n = 0.0;
  for (int i = 0; i < 64; i++) {
    if (float(i) >= u_p_samples) break;
    acc += T(u_orig, v_uv + m * ((float(i) + 0.5) / u_p_samples - 0.5) * px); n += 1.0;
  }
  gl_FragColor = acc / max(n, 1.0);
}`
const RSMB_FX: PackEffect = {
  history: true,
  def: {
    type: 'pro_rsmb', name: 'RSMB Pixel Motion Blur', category: 'stylize', heavy: true,
    description: 'ReelSmart Motion Blur style: measures how every pixel moves from the previous frame (optical flow) and blurs along it — real motion blur on footage, anime and whole comps (use it on an adjustment layer). Needs consecutive frames: shows while playing and in the export.',
    params: [P('amount', 'Blur Amount', 0, 1000, 1, 50), P('samples', 'Shutter Angle', 0, 360, 1, 180), P('sensitivity', 'Motion Sensitivity', 0, 100, 1, 50), P('maxblur', 'Max Blur (px)', 0, 1000, 1, 100)],
  },
  passes: [
    { input: 'orig', aux: 'hist', scale: 1 / 16, fs: RSMB_PACK },
    { input: 0, scale: 1 / 16, dir: [1 / 16, 0], fs: RSMB_MATCH },
    { input: 'orig', aux: 'hist', scale: 0.25, fs: RSMB_PACK },
    { input: 2, aux: 1, scale: 0.25, dir: [0.25, 0], fs: RSMB_LK },
    { input: 2, aux: 3, scale: 0.25, dir: [0.25, 0], fs: RSMB_LK },
    { input: 'orig', aux: 4, scale: 1, fs: RSMB_BLUR },
  ],
}

const EFFECTS: PackEffect[] = [
  RSMB_FX,
  // ------------------------------------------------------------- glows
  {
    def: {
      type: 'sx_deep_glow', name: 'Super Glow', category: 'lighting', heavy: true,
      description: 'Physically-inspired multi-radius glow. Bright parts bloom far beyond the layer — the classic anime highlight.',
      params: [P('threshold', 'Threshold', 0, 1, 0.01, 0.55), P('radius', 'Radius', 1, 80, 1, 30), P('intensity', 'Intensity', 0, 6, 0.05, 1.6),
        P('hue', 'Tint Hue', 0, 360, 1, 275), P('tint', 'Tint Amount', 0, 1, 0.01, 0.35), P('chroma', 'Aberration', 0, 1, 0.01, 0.2),
        P('softness', 'Threshold Softness', 0, 0.5, 0.01, 0.08), P('color_a', 'Glow Color A', 0, 1, 0.01, 1.0), P('color_b', 'Glow Color B', 0, 1, 0.01, 0.0),
        P('blend_mode', 'Blend Mode', 0, 2, 1, 0), P('composite', 'Composite Original', 0, 1, 1, 1)],
    },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `uniform float u_p_threshold, u_p_softness; void main(){ vec4 c=T(u_orig,v_uv); float l=luma(c.rgb); float b=smoothstep(u_p_threshold, u_p_threshold+max(u_p_softness,0.001), l); gl_FragColor=vec4(c.rgb*b, b*c.a); }` },
      ...blurPair(0.5, p => p.radius * 0.33),
      ...blurPair(0.5, p => p.radius * 0.67),
      ...blurPair(0.5, p => p.radius),
      { input: 2, aux: 4, fs: HEAD + `uniform float u_p_intensity, u_p_hue, u_p_tint, u_p_chroma, u_p_color_a, u_p_color_b, u_p_blend_mode, u_p_composite;
        void main(){
          vec4 o=T(u_orig,v_uv);
          vec2 px=1.0/u_res;
          vec2 d=vec2(u_p_chroma*0.005,0.0)*px;
          
          vec3 a=vec3(T(u_tex,v_uv+d).r, T(u_tex,v_uv).g, T(u_tex,v_uv-d).b);
          vec3 b=vec3(T(u_aux,v_uv+d*2.0).r, T(u_aux,v_uv).g, T(u_aux,v_uv-d*2.0).b);
          vec3 c=vec3(T(u_tex,v_uv+d*3.0).r, T(u_tex,v_uv).g, T(u_tex,v_uv-d*3.0).b);
          
          vec3 g=(a*0.333 + b*0.5 + c*1.0)*u_p_intensity;
          
          vec3 colA=hsv2rgb(vec3(u_p_hue/360.0, u_p_color_a, 1.0));
          vec3 colB=hsv2rgb(vec3(u_p_hue/360.0, u_p_color_b, 1.0));
          float lg=luma(g);
          vec3 tint=mix(colB, colA, smoothstep(0.1, 0.9, lg));
          g=mix(g, g*tint, u_p_tint);
          
          g=pow(g, vec3(1.0/2.2));
          vec3 base=pow(o.rgb, vec3(1.0/2.2));
          vec3 result;
          if(u_p_blend_mode < 0.5){
            result=base + g*(1.0-base);
          }else if(u_p_blend_mode < 1.5){
            result=base + g;
          }else{
            result=mix(2.0*base*g, 1.0-2.0*(1.0-base)*(1.0-g), step(0.5, base));
          }
          result=pow(result, vec3(2.2));
          
          float ga=clamp(luma(g),0.0,1.0);
          float oa=o.a;
          vec3 final_rgb=mix(result, o.rgb, 1.0-u_p_composite);
          gl_FragColor=vec4(final_rgb, max(oa, ga*u_p_composite));
        }` },
    ],
  },
  {
    def: {
      type: 'sx_edge_glow', name: 'Neon Edge Glow', category: 'lighting', heavy: true,
      description: 'Finds edges and lights them like neon tubes (great on line art and text).',
      params: [P('width', 'Edge Width', 0.5, 8, 0.1, 2.0), P('radius', 'Glow Radius', 1, 80, 1, 20), P('intensity', 'Intensity', 0, 10, 0.05, 2.5), P('hue', 'Hue', 0, 360, 1, 285), P('saturation', 'Saturation', 0, 1, 0.01, 0.9), P('brightness', 'Brightness', 0, 2, 0.01, 1.0), P('cycle', 'Hue Cycle (°/s)', 0, 360, 1, 0), P('threshold', 'Edge Threshold', 0, 1, 0.001, 0.05), P('keep', 'Keep Source', 0, 1, 0.01, 1)],
    },
    passes: [
      { input: 'orig', fs: HEAD + `uniform float u_p_width, u_p_hue, u_p_saturation, u_p_brightness, u_p_cycle, u_p_threshold;
        void main(){ vec2 px=u_p_width/u_res; float edge=0.0; float c=T(u_orig,v_uv).a;
        for(int i=0;i<16;i++){ float ang=float(i)*0.392699; vec2 o=vec2(cos(ang),sin(ang))*px; float s=T(u_orig,v_uv+o).a; edge=max(edge, abs(s-c)); }
        float e=smoothstep(u_p_threshold, u_p_threshold+0.15, edge);
        float hue=fract((u_p_hue+u_time*u_p_cycle)/360.0);
        vec3 col=hsv2rgb(vec3(hue, u_p_saturation, u_p_brightness));
        gl_FragColor=vec4(col*e, e); }` },
      ...blurPair(0.5, p => p.radius),
      { input: 2, aux: 0, fs: HEAD + `uniform float u_p_intensity, u_p_keep;
        void main(){ vec4 o=T(u_orig,v_uv); vec4 g=T(u_tex,v_uv)*u_p_intensity; vec4 e=T(u_aux,v_uv);
        vec3 glow=g.rgb + e.rgb;
        vec3 col=o.rgb*u_p_keep + glow;
        float ga=max(g.a, e.a);
        float oa=o.a*u_p_keep;
        gl_FragColor=vec4(col, clamp(max(oa, ga),0.0,1.0)); }` },
    ],
  },
  {
    def: {
      type: 'sx_outer_glow', name: 'Glow Stroke', category: 'lighting',
      description: 'Solid stroke + soft outer glow around the layer alpha — text and cut-out characters.',
      params: [P('stroke', 'Stroke Width', 0, 30, 0.5, 6), P('glow', 'Glow Radius', 0, 60, 1, 20), P('intensity', 'Glow Intensity', 0, 4, 0.05, 1.4), P('hue', 'Hue', 0, 360, 1, 280), P('sat', 'Saturation', 0, 1, 0.01, 0.8), P('light', 'Brightness', 0, 1, 0.01, 1)],
    },
    passes: [
      { input: 'orig', fs: HEAD + `uniform float u_p_stroke;
        void main(){ float m=T(u_orig,v_uv).a; for(int i=0;i<16;i++){ float ang=float(i)*0.3927; for(int r=1;r<=3;r++){ vec2 o=vec2(cos(ang),sin(ang))*u_p_stroke*float(r)/3.0/u_res; m=max(m,T(u_orig,v_uv+o).a);} }
        gl_FragColor=vec4(m); }` },
      ...blurPair(0.5, p => p.glow),
      { input: 2, aux: 0, fs: HEAD + `uniform float u_p_intensity, u_p_hue, u_p_sat, u_p_light;
        void main(){ vec4 o=T(u_orig,v_uv); float s=T(u_aux,v_uv).a; float g=T(u_tex,v_uv).a*u_p_intensity;
        vec3 c=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,u_p_light));
        vec3 under=c*clamp(max(s,g),0.0,1.0); float ua=clamp(max(s,g),0.0,1.0);
        gl_FragColor=vec4(mix(under, o.rgb, o.a), max(ua, o.a)); }` },
    ],
  },
  // ------------------------------------------------------------- light
  {
    def: {
      type: 'sx_light_rays', name: 'Light Rays', category: 'lighting', heavy: true,
      description: 'Volumetric god rays streaming from a point — bright pixels cast rays.',
      params: [P('cx', 'Center X', 0, 1, 0.01, 0.5), P('cy', 'Center Y', 0, 1, 0.01, 0.35), P('length', 'Ray Length', 0, 1, 0.01, 0.45), P('intensity', 'Intensity', 0, 4, 0.05, 1.2), P('threshold', 'Threshold', 0, 1, 0.01, 0.5), P('hue', 'Tint Hue', 0, 360, 1, 40)],
    },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `uniform float u_p_cx, u_p_cy, u_p_length, u_p_threshold;
        void main(){ vec2 c=vec2(u_p_cx,u_p_cy); vec2 d=(c-v_uv)*u_p_length/40.0; vec2 uv=v_uv; vec3 acc=vec3(0.0); float w=1.0;
        for(int i=0;i<40;i++){ vec4 s=T(u_orig,uv); float b=smoothstep(u_p_threshold,u_p_threshold+0.3,luma(s.rgb))*s.a; acc+=s.rgb*b*w; w*=0.965; uv+=d; }
        gl_FragColor=vec4(acc/22.0,1.0); }` },
      { input: 'prev', aux: 0, fs: HEAD + `uniform float u_p_intensity, u_p_hue;
        void main(){ vec4 o=T(u_orig,v_uv); vec3 r=T(u_tex,v_uv).rgb*u_p_intensity*mix(vec3(1.0),hsv2rgb(vec3(u_p_hue/360.0,0.45,1.0)),0.8);
        gl_FragColor=vec4(o.rgb+r, max(o.a, clamp(luma(r),0.0,1.0))); }` },
    ],
  },
  {
    def: {
      type: 'sx_lens_flare', name: 'Lens Flare', category: 'lighting',
      description: 'Procedural anamorphic flare with ghosts and streak. Animate the position for camera moves.',
      params: [P('x', 'Position X', -0.2, 1.2, 0.005, 0.5), P('y', 'Position Y', -0.2, 1.2, 0.005, 0.5), P('intensity', 'Brightness', 0, 5, 0.05, 1), P('hue', 'Hue', 0, 360, 1, 45), P('streak', 'Anamorphic Streak', 0, 3, 0.05, 1), P('ghosts', 'Ghosts', 0, 3, 0.05, 1), P('scale', 'Scale', 0.1, 3, 0.05, 1), P('rotation', 'Rotation', -180, 180, 1, 0), P('blend', 'Blend With Original', 0, 1, 0.01, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_x, u_p_y, u_p_intensity, u_p_hue, u_p_streak, u_p_ghosts, u_p_scale, u_p_rotation, u_p_blend;
      // Dither for banding-free gradients

      float noise(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f); return mix(mix(hash(i),hash(i+vec2(1.0,0.0)),f.x),mix(hash(i+vec2(0.0,1.0)),hash(i+vec2(1.0,1.0)),f.x),f.y); }
      vec3 srgb_to_linear(vec3 c){ return pow(c,vec3(2.2)); }
      vec3 linear_to_srgb(vec3 c){ return pow(c,vec3(1.0/2.2)); }
      void main(){
        vec4 o=T(u_orig,v_uv);
        vec3 base = srgb_to_linear(o.rgb);
        float ar=u_res.x/u_res.y;
        vec2 center=vec2(u_p_x,u_p_y);
        float scale = u_p_scale;
        float rot = radians(u_p_rotation);
        float cr=cos(rot), sr=sin(rot);
        vec2 d=(v_uv-center)*vec2(ar,1.0)/scale;
        d=vec2(d.x*cr-d.y*sr, d.x*sr+d.y*cr);
        float r=length(d);
        vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,0.55,1.0));
        // Main flare core - gaussian falloff for smoothness
        float core = exp(-r*r*25.0);
        // Halo - wider gaussian
        float halo = exp(-r*r*6.0);
        // Anamorphic streak - horizontal ellipse
        float streak = exp(-d.y*d.y*120.0) * exp(-d.x*d.x*2.5) * u_p_streak;
        // Chromatic aberration on streak
        vec3 streakCol = tint * streak * 0.85;
        streakCol.r *= 1.05; streakCol.b *= 0.95;
        // Ghosts - 6 positions
        vec3 ghosts = vec3(0.0);
        float ghostIntensity = u_p_ghosts * 0.35;
        vec2 axis = (vec2(0.5)-center)/scale;
        axis = vec2(axis.x*cr-axis.y*sr, axis.x*sr+axis.y*cr);
        for(int i=1;i<=6;i++){
          float k=float(i)*0.28;
          vec2 gpos = center + axis * k * 1.6 * scale;
          vec2 gd = (v_uv-gpos)*vec2(ar,1.0)/scale;
          gd = vec2(gd.x*cr-gd.y*sr, gd.x*sr+gd.y*cr);
          float gr = length(gd);
          float gsize = 0.015 + 0.025*fract(k*3.7);
          float gfall = smoothstep(gsize, gsize*2.5, gr);
          vec3 ghue = hsv2rgb(vec3(fract(u_p_hue/360.0 + k*0.12), 0.65, 1.0));
          ghosts += ghue * (1.0-gfall) * ghostIntensity * (0.7+0.3*sin(k*10.0));
        }
        // Ring artifact
        float ring = smoothstep(0.26, 0.28, r) * (1.0-smoothstep(0.28, 0.30, r));
        vec3 ringCol = tint * ring * 0.22 * u_p_ghosts;
        // Combine all flare components in linear space
        vec3 flare = tint * (core*1.8 + halo*0.45) + streakCol + ghosts + ringCol;
        flare *= u_p_intensity;
        // Subtle dither to prevent banding
        flare += (noise(v_uv*128.0+u_time*10.0)-0.5)*0.003;
        // Composite: screen blend for flare, then blend with original
        vec3 result = 1.0 - (1.0-base)*(1.0-flare);
        result = mix(base, result, u_p_blend);
        // Alpha: max of original and flare luminance
        float flareAlpha = clamp(luma(flare),0.0,1.0);
        float outAlpha = max(o.a, flareAlpha);
        gl_FragColor=vec4(linear_to_srgb(result), outAlpha);
      }` }],
  },
  {
    def: {
      type: 'sx_light_leak', name: 'Light Leak', category: 'lighting',
      description: 'Warm film light leaks drifting across the frame.',
      params: [P('intensity', 'Intensity', 0, 2, 0.05, 0.8), P('speed', 'Speed', 0, 3, 0.05, 0.6), P('hue', 'Hue', 0, 360, 1, 20), P('seed', 'Seed', 0, 100, 1, 7)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_intensity, u_p_speed, u_p_hue, u_p_seed;
      void main(){ vec4 o=T(u_orig,v_uv); float t=u_time*u_p_speed+u_p_seed; vec3 acc=vec3(0.0);
      for(int i=0;i<4;i++){ float fi=float(i); vec2 c=vec2(0.5+0.6*sin(t*0.7+fi*2.1), 0.5+0.5*cos(t*0.5+fi*1.7)); float d=length((v_uv-c)*vec2(1.3,1.0));
        acc+=hsv2rgb(vec3(fract(u_p_hue/360.0+fi*0.06),0.8,1.0))*exp(-d*d*5.0); }
      vec3 l=acc*u_p_intensity*0.6; gl_FragColor=vec4(1.0-(1.0-o.rgb)*(1.0-l), o.a); }` }],
  },
  // ------------------------------------------------------------- distort
  {
    def: {
      type: 'sx_shockwave', name: 'Shockwave', category: 'distortion',
      description: 'Expanding impact ring that refracts the image. Keyframe Progress 0→1 on the hit.',
      params: [P('cx', 'Center X', 0, 1, 0.01, 0.5), P('cy', 'Center Y', 0, 1, 0.01, 0.5), P('progress', 'Progress', 0, 1, 0.01, 0.4), P('strength', 'Strength', 0, 0.2, 0.002, 0.06), P('width', 'Ring Width', 0.01, 0.4, 0.005, 0.09), P('chroma', 'Chromatic', 0, 1, 0.01, 0.5)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_cx, u_p_cy, u_p_progress, u_p_strength, u_p_width, u_p_chroma;
      void main(){ float ar=u_res.x/u_res.y; vec2 c=vec2(u_p_cx,u_p_cy); vec2 d=(v_uv-c)*vec2(ar,1.0); float r=length(d); float R=u_p_progress*1.2;
      float x=(r-R)/u_p_width; float ring=exp(-x*x*4.0)*(1.0-u_p_progress*0.7); vec2 n=normalize(d+1e-5)/vec2(ar,1.0);
      vec2 off=n*ring*u_p_strength*sign(x+1e-4)*-1.0;
      vec4 g=T(u_orig,v_uv+off); float rr=T(u_orig,v_uv+off*(1.0+u_p_chroma)).r; float bb=T(u_orig,v_uv+off*(1.0-u_p_chroma)).b;
      gl_FragColor=vec4(rr,g.g,bb,g.a)+vec4(vec3(ring*0.25),0.0); }` }],
  },
  {
    def: {
      type: 'sx_twirl', name: 'Twirl', category: 'distortion',
      description: 'Spiral distortion around a center — transitions and dream sequences.',
      params: [P('angle', 'Angle (°)', -1440, 1440, 1, 180), P('radius', 'Radius', 0.05, 1.5, 0.01, 0.5), P('cx', 'Center X', 0, 1, 0.01, 0.5), P('cy', 'Center Y', 0, 1, 0.01, 0.5)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_angle, u_p_radius, u_p_cx, u_p_cy;
      void main(){ float ar=u_res.x/u_res.y; vec2 c=vec2(u_p_cx,u_p_cy); vec2 d=(v_uv-c)*vec2(ar,1.0); float r=length(d);
      float k=clamp(1.0-r/u_p_radius,0.0,1.0); float a=radians(u_p_angle)*k*k; float s=sin(a), co=cos(a);
      d=vec2(d.x*co-d.y*s, d.x*s+d.y*co); gl_FragColor=T(u_orig, c+d/vec2(ar,1.0)); }` }],
  },
  {
    def: {
      type: 'sx_lens_distort', name: 'Lens Distortion', category: 'distortion',
      description: 'Barrel / fisheye (positive) or pincushion (negative) lens curvature with edge fringing.',
      params: [P('amount', 'Curvature', -1, 1, 0.01, 0.35), P('zoom', 'Zoom', 0.5, 2, 0.01, 1), P('fringe', 'Edge Fringe', 0, 1, 0.01, 0.3)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_zoom, u_p_fringe;
      vec2 dist(vec2 uv, float k){
        vec2 d=uv-0.5;
        float r2=dot(d,d);
        float r=sqrt(r2);
        if(r<0.0001) return uv;
        float newR=r*(1.0+k*r2)/u_p_zoom;
        return 0.5+d*(newR/r);
      }
      void main(){
        vec2 a=dist(v_uv,u_p_amount);
        vec2 b=dist(v_uv,u_p_amount*(1.0+0.2*u_p_fringe));
        vec2 c=dist(v_uv,u_p_amount*(1.0-0.2*u_p_fringe));
        vec4 g=T(u_orig,a);
        float m=smoothstep(0.0,0.015,a.x)*smoothstep(1.0,0.985,a.x)*smoothstep(0.0,0.015,a.y)*smoothstep(1.0,0.985,a.y);
        gl_FragColor=vec4(T(u_orig,b).r,g.g,T(u_orig,c).b,g.a)*m;
      }` }],
  },
  {
    def: {
      type: 'sx_kaleido', name: 'Kaleidoscope', category: 'distortion',
      description: 'Mirrored radial segments — psychedelic openings and transitions.',
      params: [P('segments', 'Segments', 1, 100, 1, 6), P('rotation', 'Rotation (°)', -360, 360, 1, 0), P('zoom', 'Zoom', 0.01, 10, 0.01, 1), P('centerX', 'Center X', -1, 1, 0.01, 0), P('centerY', 'Center Y', -1, 1, 0.01, 0)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_segments, u_p_rotation, u_p_zoom, u_p_centerX, u_p_centerY;
      void main(){
        vec2 center = vec2(0.5 + u_p_centerX * 0.5, 0.5 - u_p_centerY * 0.5);
        float ar = u_res.x / u_res.y;
        vec2 d = (v_uv - center) * vec2(ar, 1.0) / u_p_zoom;
        float r = length(d);
        float a = atan(d.y, d.x) + radians(u_p_rotation);
        float seg = 6.28318530718 / u_p_segments;
        a = mod(a + seg * 0.5, seg) - seg * 0.5;
        a = abs(a);
        vec2 p = vec2(cos(a), sin(a)) * r;
        vec2 uv = center + p / vec2(ar, 1.0);
        vec4 c = T(u_orig, uv);
        gl_FragColor = c;
      }` }],
  },
  // ------------------------------------------------------------- stylize
  {
    def: {
      type: 'sx_chroma', name: 'Prism / Chromatic Aberration', category: 'stylize',
      description: 'Radial RGB separation that grows toward the edges, like cheap glass or an impact frame.',
      params: [P('amount', 'Amount', 0, 0.08, 0.001, 0.012), P('radial', 'Radial (0 = linear)', 0, 1, 0.01, 1), P('angle', 'Angle (°)', 0, 360, 1, 0)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_radial, u_p_angle;
      void main(){ vec2 lin=vec2(cos(radians(u_p_angle)),sin(radians(u_p_angle))); vec2 dir=mix(lin,(v_uv-0.5)*2.0,u_p_radial)*u_p_amount;
      vec4 g=T(u_orig,v_uv); vec4 r=T(u_orig,v_uv+dir); vec4 b=T(u_orig,v_uv-dir);
      gl_FragColor=vec4(r.r,g.g,b.b,max(g.a,max(r.a,b.a))); }` }],
  },
  {
    def: {
      type: 'sx_glitch', name: 'Digital Damage', category: 'stylize',
      description: 'Datamosh-style block glitches, RGB tears and scan displacement.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 0.4), P('blocks', 'Block Count', 2, 60, 1, 18), P('speed', 'Speed', 0, 30, 0.5, 12), P('shift', 'RGB Shift', 0, 0.1, 0.001, 0.02), P('direction', 'Direction', 0, 1, 1, 0), P('seed', 'Seed', 0, 1000, 1, 0), P('smooth', 'Smooth Blocks', 0, 1, 1, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_blocks, u_p_speed, u_p_shift, u_p_direction, u_p_seed, u_p_smooth;
      float ghash(vec2 p){ p=fract(p*0.1031); p+=dot(p,p+33.33); return fract(p.x*p.y*73.33); }
      void main(){
        float t=floor(u_time*u_p_speed)+u_p_seed;
        vec2 blockCount=vec2(u_p_blocks,u_p_blocks*0.6);
        vec2 blockId=floor(v_uv*blockCount);
        float n=ghash(blockId+vec2(t,0.0));
        vec2 uv=v_uv;
        float blockGlitch=smoothstep(0.0,u_p_amount*0.5,n);
        float blockOffset=(ghash(blockId*1.7+vec2(t,0.0))-0.5)*0.15*u_p_amount;
        if(u_p_direction<0.5) uv.x+=blockOffset*blockGlitch; else uv.y+=blockOffset*blockGlitch;
        float lineId=floor(v_uv.y*120.0);
        float lineHash=ghash(vec2(lineId,t));
        float lineGlitch=smoothstep(0.0,u_p_amount*0.12,lineHash);
        float lineOffset=(lineHash-0.05)*0.4;
        if(u_p_direction<0.5) uv.x+=lineOffset*lineGlitch; else uv.y+=lineOffset*lineGlitch;
        float shiftAmount=u_p_shift*mix(0.25,1.0,blockGlitch);
        vec2 shiftVec=u_p_direction<0.5?vec2(shiftAmount,0.0):vec2(0.0,shiftAmount);
        vec4 center=T(u_orig,uv);
        vec4 r=T(u_orig,uv+shiftVec);
        vec4 b=T(u_orig,uv-shiftVec);
        gl_FragColor=vec4(r.r,center.g,b.b,center.a);
      }` }],
  },
  {
    def: {
      type: 'sx_vhs', name: 'VHS / Analog', category: 'stylize',
      description: 'Tape look: chroma bleed, tracking noise band, scanlines and soft jitter.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 0.7), P('noise', 'Noise', 0, 1, 0.01, 0.35), P('scan', 'Scanlines', 0, 1, 0.01, 0.4), P('bleed', 'Chroma Bleed', 0, 0.03, 0.0005, 0.006)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_noise, u_p_scan, u_p_bleed;
      void main(){ vec2 uv=v_uv; float band=smoothstep(0.0,0.03,abs(fract(uv.y-u_time*0.15)-0.5)-0.02);
      uv.x+=(1.0-band)*0.012*u_p_amount+(hash(vec2(floor(uv.y*240.0),floor(u_time*24.0)))-0.5)*0.002*u_p_amount;
      vec4 c=T(u_orig,uv); float r=T(u_orig,uv+vec2(u_p_bleed,0.0)).r; float b=T(u_orig,uv-vec2(u_p_bleed,0.0)).b;
      vec3 col=vec3(r,c.g,b); col*=1.0-u_p_scan*0.25*(0.5+0.5*sin(uv.y*u_res.y*3.14159));
      col+=(hash(uv*u_res+u_time*60.0)-0.5)*u_p_noise*0.25; col+=(1.0-band)*0.08*u_p_amount;
      gl_FragColor=vec4(mix(c.rgb,col,u_p_amount),c.a); }` }],
  },
  // ------------------------------------------------------------- AnimeStudio originals (v26)
  {
    def: {
      type: 'sx_focus_lines', name: 'Focus Lines (Anime)', category: 'anime',
      description: 'Radial manga speed lines that rush toward a point — the classic anime impact frame.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 0.8), P('density', 'Density', 20, 400, 1, 160), P('inner', 'Clear Center', 0, 0.9, 0.01, 0.35), P('cx', 'Center X', -1, 1, 0.01, 0), P('cy', 'Center Y', -1, 1, 0.01, 0), P('speed', 'Flicker', 0, 30, 0.5, 12)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_density, u_p_inner, u_p_cx, u_p_cy, u_p_speed;
      void main(){ vec4 c=T(u_orig,v_uv); vec2 d=v_uv-vec2(0.5+u_p_cx*0.5,0.5-u_p_cy*0.5); d.x*=u_res.x/u_res.y;
      float a=atan(d.y,d.x)/6.28318+0.5; float k=floor(a*u_p_density); float rnd=hash(vec2(k,floor(u_time*u_p_speed)));
      float w=step(0.55,rnd)*smoothstep(u_p_inner,u_p_inner+0.35+rnd*0.3,length(d));
      gl_FragColor=vec4(mix(c.rgb,vec3(1.0),w*u_p_amount),max(c.a,w*u_p_amount)); }` }],
  },
  {
    def: {
      type: 'sx_impact_frame', name: 'Impact Frame', category: 'anime',
      description: 'High-contrast black & white (or inverted) flash frame used on big hits.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 1), P('threshold', 'Threshold', 0, 1, 0.01, 0.5), P('invert', 'Invert', 0, 1, 1, 1), P('softness', 'Softness', 0, 0.3, 0.01, 0.04)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_threshold, u_p_invert, u_p_softness;
      void main(){ vec4 c=T(u_orig,v_uv); float l=smoothstep(u_p_threshold-u_p_softness,u_p_threshold+u_p_softness,luma(c.rgb));
      l=mix(l,1.0-l,u_p_invert); gl_FragColor=vec4(mix(c.rgb,vec3(l),u_p_amount),c.a); }` }],
  },
  {
    def: {
      type: 'sx_rgb_shake', name: 'RGB Shake', category: 'stylize',
      description: 'Animated RGB channel split that jitters — punchy on beats and shakes.',
      params: [P('amount', 'Offset (px)', 0, 100, 0.5, 10), P('speed', 'Speed (Hz)', 0, 30, 0.1, 2), P('angle', 'Angle', 0, 360, 1, 0), P('jitterAmount', 'Jitter Amount', 0, 1, 0.01, 0.3), P('jitterSpeed', 'Jitter Speed (Hz)', 0, 60, 0.5, 15), P('mode', 'Mode', 0, 1, 1, 0), P('rbBias', 'R/B Balance', 0, 1, 0.01, 0.5)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_speed, u_p_angle, u_p_jitterAmount, u_p_jitterSpeed, u_p_mode, u_p_rbBias;
      void main(){ vec2 uv=v_uv; vec4 center=T(u_orig,uv); vec2 offset_uv=vec2(u_p_amount)/u_res;
      float base_phase=u_time*u_p_speed*6.28318530718; float base_wave=sin(base_phase);
      float jitter_t=u_time*u_p_jitterSpeed; float jitter_frame=floor(jitter_t); float jitter_frac=fract(jitter_t);
      float jitter1=hash(vec2(jitter_frame,123.456))-0.5; float jitter2=hash(vec2(jitter_frame+1.0,123.456))-0.5;
      float jitter_frac_smooth=jitter_frac*jitter_frac*(3.0-2.0*jitter_frac); float jitter=mix(jitter1,jitter2,jitter_frac_smooth)*2.0;
      float angle=radians(u_p_angle)+jitter*u_p_jitterAmount*0.5; vec2 dir=vec2(cos(angle),sin(angle));
      float wave_factor=0.5+0.5*base_wave; vec2 base_offset=dir*offset_uv*wave_factor;
      if(u_p_mode<0.5){ float bias=u_p_rbBias; vec2 r_off=base_offset*(0.5+bias); vec2 b_off=-base_offset*(1.5-bias);
        float r=T(u_orig,uv+r_off).r; float g=center.g; float b=T(u_orig,uv+b_off).b; gl_FragColor=vec4(r,g,b,center.a); }
      else{ vec2 r_off=base_offset; vec2 g_off=vec2(0.0); vec2 b_off=-base_offset;
        float r=T(u_orig,uv+r_off).r; float g=T(u_orig,uv+g_off).g; float b=T(u_orig,uv+b_off).b; gl_FragColor=vec4(r,g,b,center.a); } }` }],
  },
  {
    def: {
      type: 'sx_cel_shade', name: 'Cel Shade', category: 'anime',
      description: 'Flat anime color bands with dark ink outlines.',
      params: [P('levels', 'Color Bands', 2, 12, 1, 5), P('lines', 'Outline', 0, 1, 0.01, 0.7), P('width', 'Line Width', 0.5, 4, 0.1, 1.2)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_levels, u_p_lines, u_p_width;
      void main(){ vec4 c=T(u_orig,v_uv); vec3 q=floor(c.rgb*u_p_levels+0.5)/u_p_levels; vec2 px=u_p_width/u_res;
      float gx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb)-luma(T(u_orig,v_uv-vec2(px.x,0.0)).rgb);
      float gy=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb)-luma(T(u_orig,v_uv-vec2(0.0,px.y)).rgb);
      float e=smoothstep(0.08,0.25,length(vec2(gx,gy))); gl_FragColor=vec4(q*(1.0-e*u_p_lines),c.a); }` }],
  },
  {
    def: {
      type: 'sx_manga_tone', name: 'Manga Screentone', category: 'anime',
      description: 'Black & white manga page: halftone dots in the shadows and ink lines.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 1), P('dots', 'Dot Size', 2, 20, 0.5, 6), P('contrast', 'Contrast', 0, 1, 0.01, 0.5)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_dots, u_p_contrast;
      void main(){ vec4 c=T(u_orig,v_uv); float l=luma(c.rgb); l=clamp((l-0.5)*(1.0+u_p_contrast*2.0)+0.5,0.0,1.0);
      vec2 p=v_uv*u_res/u_p_dots; mat2 r=mat2(0.707,-0.707,0.707,0.707); p=r*p; vec2 f=fract(p)-0.5;
      float dotv=step(length(f), sqrt(1.0-l)*0.6); float m=l>0.85?1.0:(l<0.15?0.0:1.0-dotv);
      gl_FragColor=vec4(mix(c.rgb,vec3(m),u_p_amount),c.a); }` }],
  },
  {
    def: {
      type: 'sx_pixel_sort', name: 'Pixel Sort Glitch', category: 'stylize',
      description: 'Streaks bright pixels down the frame like a pixel-sorting glitch.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 0.7), P('threshold', 'Threshold', 0, 1, 0.01, 0.6), P('length', 'Length', 0, 0.5, 0.005, 0.15), P('angle', 'Angle', 0, 360, 1, 90), P('jitter', 'Jitter', 0, 1, 0.01, 0), P('mode', 'Mode', 0, 3, 1, 0)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_threshold, u_p_length, u_p_angle, u_p_jitter, u_p_mode;
      void main(){ vec4 c=T(u_orig,v_uv); vec3 col=c.rgb; float a=c.a;
        vec3 lin=col*col; float lum=dot(lin,vec3(0.2126,0.7152,0.0722));
        float ang=radians(u_p_angle); vec2 dir=vec2(cos(ang),sin(ang))*u_p_length;
        float jitterHash=hash(v_uv*123.456); vec2 jitterOffset=(vec2(jitterHash,hash(v_uv*789.123))-0.5)*u_p_jitter*u_p_length*0.1;
        vec3 best=col; float bestLum=lum; bool dark=u_p_mode>0.5&&u_p_mode<1.5; bool avg=u_p_mode>1.5&&u_p_mode<2.5; bool rnd=u_p_mode>2.5;
        vec3 accCol=vec3(0.0); int count=0;
        for(int i=1;i<=32;i++){ float t=float(i)/32.0; vec2 suv=v_uv-dir*t+jitterOffset;
          vec3 s=T(u_orig,suv).rgb; vec3 sLin=s*s; float l=dot(sLin,vec3(0.2126,0.7152,0.0722));
          float thresh=smoothstep(u_p_threshold-0.02,u_p_threshold+0.02,l);
          if(dark){ if(l<bestLum&&thresh>0.5){ best=s; bestLum=l; } }
          else if(avg){ if(l>u_p_threshold){ accCol+=s; count++; } }
          else if(rnd){ if(l>u_p_threshold&&hash(vec2(float(i),jitterHash))>0.5){ best=s; bestLum=l; } }
          else{ if(l>bestLum&&thresh>0.5){ best=s; bestLum=l; } } }
        if(avg&&count>0){ best=accCol/float(count); }
        gl_FragColor=vec4(mix(col,best,u_p_amount),a); }` }],
  },
  {
    def: {
      type: 'sx_film', name: 'Film Look', category: 'color',
      description: 'Grain, halation, vignette and a filmic tone curve in one.',
      params: [P('grain', 'Grain', 0, 1, 0.01, 0.25), P('size', 'Grain Size', 0.5, 4, 0.1, 1.4), P('vignette', 'Vignette', 0, 1, 0.01, 0.35), P('warmth', 'Warmth', -1, 1, 0.01, 0.15), P('contrast', 'Contrast', 0, 1, 0.01, 0.3)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_grain, u_p_size, u_p_vignette, u_p_warmth, u_p_contrast;
      void main(){ vec4 c=T(u_orig,v_uv); vec3 col=c.rgb; col=mix(col, col*col*(3.0-2.0*col), u_p_contrast);
      col*=vec3(1.0+0.08*u_p_warmth,1.0,1.0-0.08*u_p_warmth);
      vec2 g=floor(v_uv*u_res/u_p_size); col+=(hash(g+fract(u_time*7.0)*100.0)-0.5)*u_p_grain*0.35;
      float v=smoothstep(0.95,0.35,length(v_uv-0.5)*1.25); col*=mix(1.0,v,u_p_vignette);
      gl_FragColor=vec4(col,c.a); }` }],
  },
  {
    def: {
      type: 'sx_duotone', name: 'Duotone / Gradient Map', category: 'color',
      description: 'Maps shadows and highlights to two colors — poster and manga cover looks.',
      params: [P('hue1', 'Shadow Hue', 0, 360, 1, 260), P('hue2', 'Highlight Hue', 0, 360, 1, 30), P('sat', 'Saturation', 0, 1, 0.01, 0.8), P('mix', 'Mix', 0, 1, 0.01, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_hue1, u_p_hue2, u_p_sat, u_p_mix;
      void main(){ vec4 c=T(u_orig,v_uv); float l=luma(c.rgb); vec3 a=hsv2rgb(vec3(u_p_hue1/360.0,u_p_sat,0.25)); vec3 b=hsv2rgb(vec3(u_p_hue2/360.0,u_p_sat*0.6,1.0));
      gl_FragColor=vec4(mix(c.rgb,mix(a,b,smoothstep(0.0,1.0,l)),u_p_mix),c.a); }` }],
  },
  {
    def: {
      type: 'sx_hue_cycle', name: 'Rainbow Cycle', category: 'color',
      description: 'Animated hue rotation — RGB edit flashes and neon loops.',
      params: [P('speed', 'Speed (°/s)', -720, 720, 1, 180), P('offset', 'Offset (°)', 0, 360, 1, 0), P('mix', 'Mix', 0, 1, 0.01, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_speed, u_p_offset, u_p_mix;
      vec3 hueRot(vec3 c, float a){ const vec3 k=vec3(0.57735); float co=cos(a); return c*co+cross(k,c)*sin(a)+k*dot(k,c)*(1.0-co); }
      void main(){ vec4 c=T(u_orig,v_uv); gl_FragColor=vec4(mix(c.rgb,hueRot(c.rgb,radians(u_p_offset+u_time*u_p_speed)),u_p_mix),c.a); }` }],
  },
  // ---- Copy CC: per-channel tone curves (9 points each) measured by histogram matching against a
  // reference edit, plus a saturation match. Editable like AE Curves points.
  {
    def: {
      type: 'sx_color_match', name: 'Copy CC (Color Match)', category: 'color',
      description: 'Copies the colour of a reference edit: a saturation match, then one tone curve per channel (Red / Green / Blue, 9 points from 0% to 100%). Copy CC fills it in by measuring both videos.',
      params: [
        P('r0', 'Red 0%', 0, 1, 0.001, 0.0), P('r1', 'Red 12%', 0, 1, 0.001, 0.125), P('r2', 'Red 25%', 0, 1, 0.001, 0.25), P('r3', 'Red 38%', 0, 1, 0.001, 0.375), P('r4', 'Red 50%', 0, 1, 0.001, 0.5), P('r5', 'Red 62%', 0, 1, 0.001, 0.625), P('r6', 'Red 75%', 0, 1, 0.001, 0.75), P('r7', 'Red 88%', 0, 1, 0.001, 0.875), P('r8', 'Red 100%', 0, 1, 0.001, 1.0),
        P('g0', 'Green 0%', 0, 1, 0.001, 0.0), P('g1', 'Green 12%', 0, 1, 0.001, 0.125), P('g2', 'Green 25%', 0, 1, 0.001, 0.25), P('g3', 'Green 38%', 0, 1, 0.001, 0.375), P('g4', 'Green 50%', 0, 1, 0.001, 0.5), P('g5', 'Green 62%', 0, 1, 0.001, 0.625), P('g6', 'Green 75%', 0, 1, 0.001, 0.75), P('g7', 'Green 88%', 0, 1, 0.001, 0.875), P('g8', 'Green 100%', 0, 1, 0.001, 1.0),
        P('b0', 'Blue 0%', 0, 1, 0.001, 0.0), P('b1', 'Blue 12%', 0, 1, 0.001, 0.125), P('b2', 'Blue 25%', 0, 1, 0.001, 0.25), P('b3', 'Blue 38%', 0, 1, 0.001, 0.375), P('b4', 'Blue 50%', 0, 1, 0.001, 0.5), P('b5', 'Blue 62%', 0, 1, 0.001, 0.625), P('b6', 'Blue 75%', 0, 1, 0.001, 0.75), P('b7', 'Blue 88%', 0, 1, 0.001, 0.875), P('b8', 'Blue 100%', 0, 1, 0.001, 1.0),
        P('sat', 'Saturation', 0, 3, 0.01, 1), P('mix', 'Mix with Original', 0, 1, 0.01, 1),
      ],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_r0, u_p_r1, u_p_r2, u_p_r3, u_p_r4, u_p_r5, u_p_r6, u_p_r7, u_p_r8, u_p_g0, u_p_g1, u_p_g2, u_p_g3, u_p_g4, u_p_g5, u_p_g6, u_p_g7, u_p_g8, u_p_b0, u_p_b1, u_p_b2, u_p_b3, u_p_b4, u_p_b5, u_p_b6, u_p_b7, u_p_b8, u_p_sat, u_p_mix;
      float cv_r(float x){ x=clamp(x,0.0,1.0)*8.0; if(x<=1.0) return mix(u_p_r0,u_p_r1,x-0.0); if(x<=2.0) return mix(u_p_r1,u_p_r2,x-1.0); if(x<=3.0) return mix(u_p_r2,u_p_r3,x-2.0); if(x<=4.0) return mix(u_p_r3,u_p_r4,x-3.0); if(x<=5.0) return mix(u_p_r4,u_p_r5,x-4.0); if(x<=6.0) return mix(u_p_r5,u_p_r6,x-5.0); if(x<=7.0) return mix(u_p_r6,u_p_r7,x-6.0); if(x<=8.0) return mix(u_p_r7,u_p_r8,x-7.0); return u_p_r8; }
      float cv_g(float x){ x=clamp(x,0.0,1.0)*8.0; if(x<=1.0) return mix(u_p_g0,u_p_g1,x-0.0); if(x<=2.0) return mix(u_p_g1,u_p_g2,x-1.0); if(x<=3.0) return mix(u_p_g2,u_p_g3,x-2.0); if(x<=4.0) return mix(u_p_g3,u_p_g4,x-3.0); if(x<=5.0) return mix(u_p_g4,u_p_g5,x-4.0); if(x<=6.0) return mix(u_p_g5,u_p_g6,x-5.0); if(x<=7.0) return mix(u_p_g6,u_p_g7,x-6.0); if(x<=8.0) return mix(u_p_g7,u_p_g8,x-7.0); return u_p_g8; }
      float cv_b(float x){ x=clamp(x,0.0,1.0)*8.0; if(x<=1.0) return mix(u_p_b0,u_p_b1,x-0.0); if(x<=2.0) return mix(u_p_b1,u_p_b2,x-1.0); if(x<=3.0) return mix(u_p_b2,u_p_b3,x-2.0); if(x<=4.0) return mix(u_p_b3,u_p_b4,x-3.0); if(x<=5.0) return mix(u_p_b4,u_p_b5,x-4.0); if(x<=6.0) return mix(u_p_b5,u_p_b6,x-5.0); if(x<=7.0) return mix(u_p_b6,u_p_b7,x-6.0); if(x<=8.0) return mix(u_p_b7,u_p_b8,x-7.0); return u_p_b8; }
      void main(){ vec4 o=T(u_orig,v_uv); vec3 c=o.rgb;
        vec3 s=clamp(mix(vec3(luma(c)),c,u_p_sat),0.0,1.0); vec3 m=vec3(cv_r(s.r),cv_g(s.g),cv_b(s.b));
        gl_FragColor=vec4(mix(c,m,u_p_mix),o.a); }` }],
  },
  // ---- After Effects "Blur & Sharpen": Sharpen and Unsharp Mask with AE's own controls
  {
    def: {
      type: 'sx_ae_sharpen', name: 'Sharpen', category: 'stylize',
      description: 'After Effects Sharpen (Blur & Sharpen): Sharpen Amount 0–100 (up to 500). Raises the contrast where colours change.',
      params: [P('amount', 'Sharpen Amount', 0, 500, 1, 20)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount;
      void main(){ vec2 px=1.0/u_res; vec4 c=T(u_orig,v_uv); vec3 b=vec3(0.0);
      for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ if(x==0&&y==0) continue; b+=T(u_orig,v_uv+vec2(float(x),float(y))*px).rgb; }
      b/=8.0; gl_FragColor=vec4(clamp(c.rgb+(c.rgb-b)*u_p_amount*0.03,0.0,1.0),c.a); }` }],
  },
  {
    def: {
      type: 'sx_unsharp_mask', name: 'Unsharp Mask', category: 'stylize',
      description: 'After Effects Unsharp Mask (Blur & Sharpen): Amount %, Radius (px, Gaussian) and Threshold (0–255 levels that are left alone).',
      params: [P('amount', 'Amount', 0, 500, 1, 50), P('radius', 'Radius', 0.1, 100, 0.1, 1), P('threshold', 'Threshold', 0, 255, 1, 0)],
    },
    passes: [
      // Gaussian with sigma = Radius (BLUR's sigma is 3/7 of its radius)
      { fs: BLUR, input: 'orig', dir: [1, 0], radius: p => (p.radius ?? 1) * 7 / 3 },
      { fs: BLUR, input: 0, dir: [0, 1], radius: p => (p.radius ?? 1) * 7 / 3 },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_amount, u_p_threshold;
        void main(){ vec4 c=T(u_orig,v_uv); vec3 b=T(u_aux,v_uv).rgb; vec3 d=c.rgb-b;
        vec3 keep=step(vec3(u_p_threshold/255.0), abs(d)*1.0001);
        gl_FragColor=vec4(clamp(c.rgb+d*keep*u_p_amount/100.0,0.0,1.0),c.a); }` },
    ],
  },
  {
    def: {
      type: 'sx_sharpen', name: 'Detail Sharpen', category: 'color',
      description: 'Unsharp-mask sharpening for soft or upscaled anime sources.',
      params: [P('amount', 'Amount', 0, 3, 0.05, 0.8), P('radius', 'Radius', 0.5, 4, 0.1, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_radius;
      void main(){ vec2 px=u_p_radius/u_res; vec4 c=T(u_orig,v_uv);
      vec3 b=(T(u_orig,v_uv+vec2(px.x,0.0)).rgb+T(u_orig,v_uv-vec2(px.x,0.0)).rgb+T(u_orig,v_uv+vec2(0.0,px.y)).rgb+T(u_orig,v_uv-vec2(0.0,px.y)).rgb)*0.25;
      gl_FragColor=vec4(clamp(c.rgb+(c.rgb-b)*u_p_amount,0.0,1.0),c.a); }` }],
  },
  {
    def: {
      type: 'sx_enhance', name: 'Detail Restore (Enhance)', category: 'color',
      description: 'Live AI-style restore: edge-aware denoise + deblock, then line-directed sharpen and detail reinjection.',
      params: [P('denoise', 'Denoise', 0, 1, 0.01, 0.35), P('deblock', 'Deblock', 0, 1, 0.01, 0.3), P('sharpen', 'Line sharpen', 0, 1, 0.01, 0.5), P('detail', 'Detail recon', 0, 1, 0.01, 0.3), P('linePreserve', 'Line protect', 0, 1, 0.01, 0.6)],
    },
    passes: [
      { input: 'prev', fs: HEAD + `uniform float u_p_denoise, u_p_deblock;
      void main(){ vec2 px=1.0/u_res; vec4 c0=T(u_tex,v_uv); vec3 c=c0.rgb; float cl=luma(c);
        vec3 acc=vec3(0.0); float ws=0.0;
        for(int i=0;i<8;i++){ float a=float(i)*0.7853981; vec3 s=T(u_tex,v_uv+vec2(cos(a),sin(a))*px*(1.0+u_p_denoise*2.0)).rgb;
          float w=exp(-abs(luma(s)-cl)*(6.0+18.0*(1.0-u_p_denoise))); acc+=s*w; ws+=w; }
        vec3 dn=acc/max(ws,1e-4);
        vec3 ba=(T(u_tex,v_uv+vec2(2.0*px.x,0.0)).rgb+T(u_tex,v_uv-vec2(2.0*px.x,0.0)).rgb+T(u_tex,v_uv+vec2(0.0,2.0*px.y)).rgb+T(u_tex,v_uv-vec2(0.0,2.0*px.y)).rgb)*0.25;
        float v=abs(luma(ba)-cl); float flatM=1.0-smoothstep(0.02,0.12,v);
        vec3 o=mix(c,dn,u_p_denoise); o=mix(o,ba,u_p_deblock*flatM*0.8);
        gl_FragColor=vec4(o,c0.a); }` },
      { input: 'prev', fs: HEAD + `uniform float u_p_sharpen, u_p_detail, u_p_linePreserve;
      void main(){ vec2 px=1.0/u_res; vec4 c0=T(u_tex,v_uv); vec3 c=c0.rgb; float lum=luma(c);
        float tl=luma(T(u_tex,v_uv+vec2(-px.x,-px.y)).rgb), tt=luma(T(u_tex,v_uv+vec2(0.0,-px.y)).rgb), tr=luma(T(u_tex,v_uv+vec2(px.x,-px.y)).rgb);
        float l=luma(T(u_tex,v_uv+vec2(-px.x,0.0)).rgb), r=luma(T(u_tex,v_uv+vec2(px.x,0.0)).rgb);
        float bl=luma(T(u_tex,v_uv+vec2(-px.x,px.y)).rgb), bb=luma(T(u_tex,v_uv+vec2(0.0,px.y)).rgb), br=luma(T(u_tex,v_uv+vec2(px.x,px.y)).rgb);
        float gx=-tl-2.0*l-bl+tr+2.0*r+br, gy=-tl-2.0*tt-tr+bl+2.0*bb+br; float gm=length(vec2(gx,gy));
        float edge=clamp(gm*1.4,0.0,1.0); vec2 g=gm>0.0001?vec2(gx,gy)/gm:vec2(0.0);
        vec3 al=(T(u_tex,v_uv+g*px*1.25).rgb+T(u_tex,v_uv-g*px*1.25).rgb)*0.5;
        float mask=mix(edge,max(edge,0.22),1.0-u_p_linePreserve);
        vec3 o=c+(c-al)*u_p_sharpen*2.6*mask;
        vec3 fine=(T(u_tex,v_uv+vec2(px.x,0.0)).rgb+T(u_tex,v_uv-vec2(px.x,0.0)).rgb+T(u_tex,v_uv+vec2(0.0,px.y)).rgb+T(u_tex,v_uv-vec2(0.0,px.y)).rgb)*0.25;
        vec3 wide=(T(u_tex,v_uv+vec2(px.x*3.0,0.0)).rgb+T(u_tex,v_uv-vec2(px.x*3.0,0.0)).rgb+T(u_tex,v_uv+vec2(0.0,px.y*3.0)).rgb+T(u_tex,v_uv-vec2(0.0,px.y*3.0)).rgb)*0.25;
        float e2=clamp(abs(lum-luma(wide))*3.0,0.0,1.0); float lm=mix(0.45,clamp(e2*1.2,0.0,1.0),u_p_linePreserve);
        o+= (c-fine)*u_p_detail*1.6*lm + (fine-wide)*u_p_detail*0.9;
        gl_FragColor=vec4(clamp(o,0.0,1.0),c0.a); }` },
    ],
  },
  {
    def: {
      type: 'sx_ink', name: 'Ink Sketch', category: 'anime',
      description: 'Turns footage into inked line art over paper, or adds ink lines on top.',
      params: [P('lines', 'Line Strength', 0, 3, 0.05, 1.2), P('paper', 'Paper Mix', 0, 1, 0.01, 0.6), P('width', 'Line Width', 0.5, 4, 0.1, 1.2), P('invert', 'Invert Lines', 0, 1, 1, 0), P('blend', 'Blend with Original', 0, 1, 0.01, 0), P('softness', 'Line Softness', 0, 1, 0.01, 0.15)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_lines, u_p_paper, u_p_width, u_p_invert, u_p_blend, u_p_softness;
      float luma3(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
      void main(){
        vec4 c0 = T(u_orig, v_uv);
        vec3 c_lin = c0.rgb * c0.rgb;
        float px = u_p_width / max(u_res.x, u_res.y);
        vec2 h = vec2(px, 0.0), v = vec2(0.0, px);
        float c00 = luma3((T(u_orig, v_uv - h - v).rgb)*(T(u_orig, v_uv - h - v).rgb));
        float c10 = luma3((T(u_orig, v_uv - v).rgb)*(T(u_orig, v_uv - v).rgb));
        float c20 = luma3((T(u_orig, v_uv + h - v).rgb)*(T(u_orig, v_uv + h - v).rgb));
        float c01 = luma3((T(u_orig, v_uv - h).rgb)*(T(u_orig, v_uv - h).rgb));
        float c21 = luma3((T(u_orig, v_uv + h).rgb)*(T(u_orig, v_uv + h).rgb));
        float c02 = luma3((T(u_orig, v_uv - h + v).rgb)*(T(u_orig, v_uv - h + v).rgb));
        float c12 = luma3((T(u_orig, v_uv + v).rgb)*(T(u_orig, v_uv + v).rgb));
        float c22 = luma3((T(u_orig, v_uv + h + v).rgb)*(T(u_orig, v_uv + h + v).rgb));
        float gx = (c20 + 2.0*c21 + c22) - (c00 + 2.0*c01 + c02);
        float gy = (c02 + 2.0*c12 + c22) - (c00 + 2.0*c10 + c20);
        float e = length(vec2(gx, gy)) * u_p_lines * 4.0;
        e = smoothstep(0.0, u_p_softness, e);
        if (u_p_invert > 0.5) e = 1.0 - e;
        vec3 paper = mix(c_lin, vec3(0.96,0.94,0.9), u_p_paper);
        vec3 ink = vec3(0.05);
        vec3 res = mix(paper, ink, e);
        float dith = fract(sin(dot(v_uv.xy, vec2(12.9898, 78.233))) * 43758.5453) * 0.005;
        res = sqrt(clamp(res + dith, 0.0, 1.0));
        vec3 orig_lin = c0.rgb * c0.rgb;
        res = mix(orig_lin, res, 1.0 - u_p_blend);
        gl_FragColor = vec4(res, c0.a);
      }` }],
  },
  {
    def: {
      type: 'sx_speed_burst', name: 'Impact Frame', category: 'anime',
      description: 'High-contrast inverted impact frame with radial streaks — the 1-2 frame hit flash of fight scenes.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 1), P('cx', 'Center X', 0, 1, 0.01, 0.5), P('cy', 'Center Y', 0, 1, 0.01, 0.5), P('lines', 'Streaks', 0, 1, 0.01, 0.7), P('invert', 'Invert', 0, 1, 1, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_cx, u_p_cy, u_p_lines, u_p_invert;
      void main(){ vec4 c=T(u_orig,v_uv); float l=luma(c.rgb); float bw=smoothstep(0.35,0.6,l); if(u_p_invert>0.5) bw=1.0-bw;
      vec2 d=v_uv-vec2(u_p_cx,u_p_cy); float a=atan(d.y,d.x); float s=step(0.82,hash(vec2(floor(a*60.0),floor(u_time*24.0))))*smoothstep(0.15,0.6,length(d));
      vec3 im=vec3(bw); im=mix(im, vec3(1.0-bw), s*u_p_lines); im=mix(im, im*vec3(1.0,0.15,0.2)+vec3(0.15,0.0,0.0), 0.25);
      gl_FragColor=vec4(mix(c.rgb,im,u_p_amount),c.a); }` }],
  },
  {
    def: {
      type: 'sx_bcc_wave', name: 'BCC Wave', category: 'distortion',
      description: 'BCC-style wave warp: height along the wave, perpendicular height, wave width, speed, phase, angle, chaos and wave lighting.',
      params: [
        P('alphaOnly', 'Process Alpha Only', 0, 1, 1, 0),
        P('height', 'Height', -200, 200, 0.1, 0), P('perp', 'Perpendicular Height', -200, 200, 0.1, 23),
        P('width', 'Wave Width', 2, 1000, 0.5, 80), P('speed', 'Speed', -20, 20, 0.01, 1), P('phase', 'Phase', -3600, 3600, 0.5, 0),
        P('angle', 'Wave Angle', -360, 360, 0.5, 45),
        P('chaos', 'Chaos: Amount', 0, 1, 0.01, 0), P('chaosScale', 'Chaos: Frequency', 0.1, 10, 0.01, 1), P('chaosSpeed', 'Chaos: Speed', 0, 10, 0.01, 1),
        P('light', 'Light: Intensity', 0, 2, 0.01, 0), P('lightAngle', 'Light: Angle', -360, 360, 0.5, 135),
        P('pinL', 'Pinning: Left Edge', 0, 1, 1, 0), P('pinR', 'Pinning: Right Edge', 0, 1, 1, 0), P('pinT', 'Pinning: Top Edge', 0, 1, 1, 0), P('pinB', 'Pinning: Bottom Edge', 0, 1, 1, 0),
        P('mix', 'Mix with Original', 0, 1, 0.01, 1),
      ],
    },
    passes: [
      { input: 'orig', fs: HEAD + `uniform float u_p_alphaOnly, u_p_height, u_p_perp, u_p_width, u_p_speed, u_p_phase, u_p_angle, u_p_chaos, u_p_chaosScale, u_p_chaosSpeed, u_p_light, u_p_lightAngle, u_p_pinL, u_p_pinR, u_p_pinT, u_p_pinB, u_p_mix;
      float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float vn(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f); return mix(mix(h21(i),h21(i+vec2(1,0)),f.x), mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),f.x), f.y); }
      void main(){
        vec2 px = v_uv * u_res; float a = u_p_angle * 0.0174533;
        vec2 dir = vec2(cos(a), sin(a)), nrm = vec2(-dir.y, dir.x);
        float s = dot(px, dir);
        float ph = 6.2831853 * (s / max(u_p_width, 1.0)) - u_time * u_p_speed * 6.2831853 + u_p_phase * 0.0174533;
        float ch = u_p_chaos * (vn(px / (60.0 / u_p_chaosScale) + u_time * u_p_chaosSpeed) * 2.0 - 1.0) * 3.14159;
        float w = sin(ph + ch), dw = cos(ph + ch);
        float pin = 1.0;
        if (u_p_pinL > 0.5) pin *= smoothstep(0.0, 0.15, v_uv.x);
        if (u_p_pinR > 0.5) pin *= smoothstep(0.0, 0.15, 1.0 - v_uv.x);
        if (u_p_pinT > 0.5) pin *= smoothstep(0.0, 0.15, 1.0 - v_uv.y);
        if (u_p_pinB > 0.5) pin *= smoothstep(0.0, 0.15, v_uv.y);
        vec2 off = (dir * u_p_height * w + nrm * u_p_perp * w) * pin;
        vec2 uv = v_uv - off / u_res;
        vec4 o = T(u_orig, v_uv), c = T(u_orig, uv);
        if (u_p_alphaOnly > 0.5) c = vec4(o.rgb, c.a);
        float la = u_p_lightAngle * 0.0174533;
        float shade = dw * dot(dir, vec2(cos(la), sin(la))) * u_p_light * 0.35 * pin;
        c.rgb = clamp(c.rgb + shade, 0.0, 1.0);
        gl_FragColor = mix(o, c, u_p_mix);
      }` },
    ],
  },
  {
    def: {
      type: 'sx_lens_blur', name: 'BCC Lens Blur', category: 'stylize', heavy: true,
      description: 'Optical lens blur (bokeh): bright highlights bloom into iris-shaped discs instead of a gaussian smear.',
      params: [P('radius', 'Blur Radius', 0, 200, 0.5, 14), P('blades', 'Iris Blades (0 = round)', 0, 12, 1, 0), P('rotation', 'Iris Rotation', 0, 360, 1, 0),
        P('thr', 'Highlight Threshold', 0, 1, 0.01, 0.85), P('gain', 'Highlight Gain', 0, 10, 0.1, 2.5), P('bloom', 'Highlight Bloom', 0, 1, 0.01, 0.0), P('mix', 'Mix with Original', 0, 1, 0.01, 1)],
    },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `uniform float u_p_thr, u_p_gain, u_p_bloom;
      void main(){
        vec4 c = T(u_orig, v_uv);
        vec3 lin = pow(c.rgb, vec3(2.2));
        float l = dot(lin, vec3(0.2126, 0.7152, 0.0722));
        float h = smoothstep(u_p_thr, 1.0, l);
        vec3 boosted = lin * (1.0 + u_p_gain * h);
        if (u_p_bloom > 0.0) {
          float b = smoothstep(u_p_thr, 1.0, l * 0.5);
          boosted += lin * u_p_bloom * b * 2.0;
        }
        gl_FragColor = vec4(boosted * c.a, c.a);
      }` },
      { scale: 0.5, radius: p => (p.radius ?? 14) * 0.5, fs: HEAD + `uniform float u_p_blades, u_p_rotation, u_p_gain;
      void main(){
        vec2 px = 1.0 / u_res;
        vec4 acc = vec4(0.0);
        float ws = 0.0;
        float blades = u_p_blades;
        float rot = u_p_rotation * 0.0174533;
        for(int i = 0; i < 96; i++){
          float fi = float(i);
          float r = sqrt((fi + 0.5) / 96.0);
          float th = fi * 2.39996323;
          if(blades >= 3.0){
            float seg = 6.2831853 / blades;
            float a = mod(th - rot, seg) - seg * 0.5;
            float corner = 0.12;
            float ca = cos(seg * 0.5);
            float cb = cos(a);
            r *= ca / max(cb, ca * corner);
          }
          vec2 tap = v_uv + vec2(cos(th), sin(th)) * r * u_radius * px;
          vec4 t = T(u_tex, tap);
          float w = t.a * (1.0 + dot(t.rgb, vec3(0.333)) * u_p_gain * 0.25);
          acc += t * w;
          ws += w;
        }
        gl_FragColor = acc / max(ws, 1e-5);
      }` },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_mix;
      void main(){
        vec4 o = T(u_orig, v_uv);
        vec4 b = T(u_aux, v_uv);
        vec3 b_srgb = pow(clamp(b.rgb / max(b.a, 1e-5), 0.0, 1.0), vec3(1.0/2.2));
        vec3 o_srgb = pow(o.rgb, vec3(1.0/2.2));
        vec3 out_srgb = mix(o_srgb, b_srgb, u_p_mix);
        gl_FragColor = vec4(pow(out_srgb, vec3(2.2)), mix(o.a, b.a, u_p_mix));
      }` },
    ],
  },
  {
    def: {
      type: 'sx_s_blur', name: 'S_Blur', category: 'stylize',
      description: 'Sapphire-style smooth blur with independent horizontal / vertical width.',
      params: [P('width', 'Blur Amount', 0, 100, 0.5, 10), P('wx', 'X Width', 0, 4, 0.01, 1), P('wy', 'Y Width', 0, 4, 0.01, 1), P('mix', 'Mix with Original', 0, 1, 0.01, 1)],
    },
    passes: [
      { fs: BLUR, input: 'orig', scale: 0.5, dir: [1, 0], radius: p => (p.width ?? 10) * (p.wx ?? 1) * 0.35 },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => (p.width ?? 10) * (p.wx ?? 1) * 0.35 },
      { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.width ?? 10) * (p.wy ?? 1) * 0.35 },
      { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.width ?? 10) * (p.wy ?? 1) * 0.35 },
      { input: 'orig', aux: 3, fs: HEAD + `uniform float u_p_mix; void main(){ vec4 o=T(u_orig,v_uv), b=T(u_aux,v_uv); gl_FragColor=mix(o,b,u_p_mix); }` },
    ],
  },
  {
    def: {
      type: 'sx_blur_mocurves', name: 'S_BlurMoCurves', category: 'motion',
      description: 'Motion blur along curved paths: shift + rotate + zoom combined (Sapphire BlurMoCurves).',
      params: [P('shiftX', 'Shift X (px)', -300, 300, 0.5, 40), P('shiftY', 'Shift Y (px)', -300, 300, 0.5, 0), P('rotate', 'Rotate (deg)', -90, 90, 0.1, 6),
        P('zoom', 'Zoom', -0.6, 0.6, 0.005, 0), P('cx', 'Center X', 0, 1, 0.01, 0.5), P('cy', 'Center Y', 0, 1, 0.01, 0.5),
        P('samples', 'Samples', 8, 64, 1, 32), P('mix', 'Mix with Original', 0, 1, 0.01, 1)],
    },
    passes: [
      { input: 'orig', fs: HEAD + `uniform float u_p_shiftX, u_p_shiftY, u_p_rotate, u_p_zoom, u_p_cx, u_p_cy, u_p_samples, u_p_mix;
      void main(){ vec2 c=vec2(u_p_cx,u_p_cy); float asp=u_res.x/u_res.y; vec4 acc=vec4(0.0); float N=max(2.0,u_p_samples);
        for(int i=0;i<64;i++){ if(float(i)>=N) break; float t=float(i)/(N-1.0)-0.5;
          float a=u_p_rotate*0.0174533*t; vec2 d=v_uv-c; d.x*=asp; d=mat2(cos(a),sin(a),-sin(a),cos(a))*d; d.x/=asp;
          vec2 uv=c+d/(1.0+u_p_zoom*t)-vec2(u_p_shiftX,-u_p_shiftY)*t/u_res;
          acc+=T(u_orig,uv); }
        vec4 b=acc/N; gl_FragColor=mix(T(u_orig,v_uv),b,u_p_mix); }` },
    ],
  },
  {
    def: {
      type: 'sx_ai_matte', name: 'AI Background Removal', category: 'anime',
      description: 'Removes the background with the AI matte exactly as the AI made it (frame-by-frame BiRefNet). No keyer, no colour changes.',
      params: [
        P('choke', 'Edge Threshold', 0.05, 0.95, 0.01, 0.5), P('soft', 'Edge Softness', 0.01, 0.5, 0.01, 0.2),
        P('invert', 'Invert (keep background)', 0, 1, 1, 0), P('view', 'View (0 Final · 1 Matte)', 0, 1, 1, 0),
      ],
    },
    passes: [
      { input: 'orig', aux: 'matte', fs: HEAD + `uniform float u_p_choke, u_p_soft, u_p_invert, u_p_view;
      void main(){ vec4 c=T(u_orig,v_uv); float m=T(u_aux,v_uv).r;
        float a=smoothstep(u_p_choke-u_p_soft,u_p_choke+u_p_soft,m); if(u_p_invert>0.5) a=1.0-a;
        if(u_p_view>0.5){ gl_FragColor=vec4(vec3(a),1.0); return; }
        gl_FragColor=vec4(c.rgb,c.a*a); }` },
    ],
  },
  {
    // AI cut-out refined like a keyer (Keylight-style controls): matte morphology,
    // hole filling, edge smoothing, screen-colour key assist, spill suppression
    // and edge colour decontamination against the local background.
    def: {
      type: 'sx_char_recolor', name: 'AI Character Recolor', category: 'anime',
      description: 'Changes the colour of the character only (uses the AI Cut-out matte). Hue shift the whole character, or pick a source colour (hair, eyes, clothes) and replace just that.',
      params: [
        P('hueShift', 'Hue Shift', -180, 180, 1, 0), P('sat', 'Saturation', 0, 2, 0.01, 1), P('bright', 'Brightness', 0.3, 2, 0.01, 1),
        P('colorize', 'Colorize (0/1)', 0, 1, 1, 0), P('newHue', 'Target Hue', 0, 360, 1, 200),
        P('srcHue', 'Source Hue (only this colour)', 0, 360, 1, 0), P('range', 'Source Range (0 = whole char)', 0, 180, 1, 0),
        P('soft', 'Edge Softness', 0.01, 0.5, 0.01, 0.15), P('invert', 'Apply to Background', 0, 1, 1, 0), P('mix', 'Mix', 0, 1, 0.01, 1),
      ],
    },
    passes: [
      { fs: BLUR, scale: 0.5, input: 'matte', dir: [1, 0], radius: () => 2 },
      { fs: BLUR, scale: 0.5, dir: [0, 1], radius: () => 2 },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_hueShift, u_p_sat, u_p_bright, u_p_colorize, u_p_newHue, u_p_srcHue, u_p_range, u_p_soft, u_p_invert, u_p_mix;
      vec3 rgb2hsv(vec3 c){ vec4 K=vec4(0.0,-1.0/3.0,2.0/3.0,-1.0); vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g)); vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r)); float d=q.x-min(q.w,q.y); float e=1.0e-10; return vec3(abs(q.z+(q.w-q.y)/(6.0*d+e)),d/(q.x+e),q.x); }
      void main(){
        vec4 c=T(u_orig,v_uv); float m=T(u_aux,v_uv).r;
        float a=smoothstep(0.5-u_p_soft,0.5+u_p_soft,m); if(u_p_invert>0.5) a=1.0-a;
        vec3 h=rgb2hsv(c.rgb);
        if(u_p_range>0.5){ float dh=abs(fract(h.x-u_p_srcHue/360.0+0.5)-0.5)*360.0; a*=(1.0-smoothstep(u_p_range*0.6,u_p_range,dh))*smoothstep(0.08,0.2,h.y); }
        vec3 n=h; n.x=u_p_colorize>0.5 ? u_p_newHue/360.0 : fract(h.x+u_p_hueShift/360.0);
        if(u_p_colorize>0.5) n.y=max(n.y,0.55);
        n.y=clamp(n.y*u_p_sat,0.0,1.0); n.z=clamp(n.z*u_p_bright,0.0,1.0);
        gl_FragColor=vec4(mix(c.rgb,hsv2rgb(n),a*u_p_mix),c.a);
      }` },
    ],
  },
  {
    def: {
      type: 'sx_cutout', name: 'AI Cut-out', category: 'anime',
      description: 'Character cut-out from the AI matte. Bake it in the Cut-out panel (tap the character), then refine it here like a chroma key.',
      params: [
        P('choke', 'Threshold', 0.05, 0.95, 0.01, 0.5), P('feather', 'Softness', 0.01, 0.5, 0.01, 0.12),
        P('grow', 'Grow / Shrink (px)', -20, 20, 0.5, 0), P('fill', 'Fill Holes (px)', 0, 40, 0.5, 4), P('smooth', 'Smooth Edges (px)', 0, 20, 0.5, 2),
        P('keyMode', 'Screen Key (0 Off · 1 Auto · 2 Green · 3 Blue)', 0, 3, 1, 1), P('keyAssist', 'Key Strength', 0, 1, 0.01, 0.6),
        P('despill', 'Spill Suppression', 0, 1, 0.01, 0.6), P('decontam', 'Edge Color Fix', 0, 1, 0.01, 0.5), P('edgeR', 'Edge Sample Radius (px)', 2, 40, 1, 10),
        P('temporal', 'Temporal Smoothing', 0, 1, 0.01, 0.35),
        P('invert', 'Invert (keep background)', 0, 1, 1, 0), P('view', 'View (0 Final · 1 Matte · 2 Status)', 0, 2, 1, 0),
      ],
    },
    passes: [
      { fs: MORPH_MAX, scale: 0.5, input: 'matte', dir: [1, 0], radius: p => (p.fill ?? 4) + Math.max(0, p.grow ?? 0) },
      { fs: MORPH_MAX, scale: 0.5, dir: [0, 1], radius: p => (p.fill ?? 4) + Math.max(0, p.grow ?? 0) },
      { fs: MORPH_MIN, scale: 0.5, dir: [1, 0], radius: p => (p.fill ?? 4) + Math.max(0, -(p.grow ?? 0)) },
      { fs: MORPH_MIN, scale: 0.5, dir: [0, 1], radius: p => (p.fill ?? 4) + Math.max(0, -(p.grow ?? 0)) },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => p.smooth ?? 2 },
      { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => p.smooth ?? 2 },
      { input: 'orig', aux: 5, radius: p => p.edgeR ?? 10, fs: HEAD + `uniform float u_p_choke, u_p_feather, u_p_keyMode, u_p_keyAssist, u_p_despill, u_p_decontam, u_p_invert, u_p_view;
      vec2 cbcr(vec3 c) { return vec2(-0.1687*c.r - 0.3313*c.g + 0.5*c.b, 0.5*c.r - 0.4187*c.g - 0.0813*c.b); }
      vec3 toLin(vec3 c) { return pow(c, vec3(2.2)); }
      vec3 toSrgb(vec3 c) { return pow(max(c, vec3(0.0)), vec3(1.0/2.2)); }
      void main(){
        vec4 c = T(u_orig, v_uv);
        float m = T(u_aux, v_uv).r;
        float a = smoothstep(u_p_choke - u_p_feather, u_p_choke + u_p_feather, m);
        vec2 px = 1.0 / u_res;
        vec3 bg = vec3(0.0); float bw = 0.0;
        const float golden = 2.39996323;
        for (int i = 0; i < 24; i++) {
          float ang = float(i) * golden;
          for (int r = 1; r <= 3; r++) {
            float jitter = fract(sin(v_uv.x * 12.9898 + v_uv.y * 78.233 + float(i)*0.1) * 43758.5453) * 0.05;
            vec2 o = vec2(cos(ang + jitter), sin(ang + jitter)) * u_radius * float(r) * 0.333 * px;
            float mm = T(u_aux, v_uv + o).r;
            float w = 1.0 - smoothstep(0.05, 0.3, mm);
            vec3 sc = T(u_orig, v_uv + o).rgb;
            bg += toLin(sc) * w; bw += w;
          }
        }
        bool hasBg = bw > 0.5;
        bg = hasBg ? toSrgb(bg / bw) : vec3(0.0);
        vec3 key = u_p_keyMode < 1.5 ? bg : u_p_keyMode < 2.5 ? vec3(0.1, 0.75, 0.2) : vec3(0.1, 0.25, 0.85);
        bool keyOn = u_p_keyMode > 0.5 && (u_p_keyMode > 1.5 || hasBg);
        if (keyOn) {
          vec3 keyLin = toLin(key);
          vec3 cLin = toLin(c.rgb);
          vec2 kc = cbcr(keyLin); float ks = length(kc);
          if (ks > 0.06) {
            vec2 cc = cbcr(cLin);
            float d = length(cc - kc) / ks;
            float km = smoothstep(0.25, 0.75, d);
            a = mix(a, a * km, u_p_keyAssist);
          }
        }
        vec3 col = c.rgb;
        vec3 colLin = toLin(col);
        if (hasBg && a > 0.02 && a < 0.98) {
          vec3 bgLin = toLin(bg);
          vec3 unLin = (colLin - (1.0 - a) * bgLin) / max(a, 0.01);
          vec3 un = toSrgb(clamp(unLin, 0.0, 1.0));
          col = mix(col, un, u_p_decontam);
          colLin = toLin(col);
        }
        vec3 sk = keyOn ? key : bg;
        vec3 skLin = toLin(sk);
        if (u_p_despill > 0.0 && (keyOn || hasBg)) {
          if (skLin.g > skLin.r && skLin.g > skLin.b) {
            float lim = max(colLin.r, colLin.b) * 0.5 + (colLin.r + colLin.b) * 0.25;
            colLin.g = mix(colLin.g, min(colLin.g, lim), u_p_despill);
          } else if (skLin.b > skLin.r && skLin.b > skLin.g) {
            float lim = max(colLin.r, colLin.g) * 0.5 + (colLin.r + colLin.g) * 0.25;
            colLin.b = mix(colLin.b, min(colLin.b, lim), u_p_despill);
          }
          col = toSrgb(colLin);
        }
        if (u_p_invert > 0.5) a = 1.0 - a;
        if (u_p_view > 1.5) { gl_FragColor = vec4(a > 0.98 ? vec3(1.0) : a < 0.02 ? vec3(0.0) : vec3(0.15, 0.55, 1.0) * (0.4 + 0.6 * a), 1.0); return; }
        if (u_p_view > 0.5) { gl_FragColor = vec4(vec3(a), 1.0); return; }
        gl_FragColor = vec4(col, c.a * a);
      }` },
    ],
  },
  {
    def: {
      type: 'sx_posterize', name: 'Cel Posterize', category: 'anime',
      description: 'Flat cel-shaded color bands with soft edges — makes footage read as anime.',
      params: [P('levels', 'Levels', 2, 12, 1, 5), P('smooth', 'Edge Softness', 0, 1, 0.01, 0.2), P('sat', 'Saturation Boost', 0, 2, 0.01, 1.2)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_levels, u_p_smooth, u_p_sat;
      void main(){ vec4 c=T(u_orig,v_uv); vec3 q=c.rgb*u_p_levels; vec3 f=fract(q); vec3 st=floor(q)+smoothstep(0.5-u_p_smooth*0.5,0.5+u_p_smooth*0.5,f);
      vec3 col=st/u_p_levels; float l=luma(col); col=mix(vec3(l),col,u_p_sat); gl_FragColor=vec4(col,c.a); }` }],
  },
]

// ------------------------------------------------------------- Sapphire-style wipes + BCC Ripple Dissolve
// One shared transition shader; each wipe picks its pattern. Wipe Percent 0 = layer fully visible, 100 = gone
// (keyframe it). Border + edge glow, softness, invert, transparent background — like the Sapphire controls.
const WIPES: [string, number, Record<string, number>][] = [
  ['Blobs', 0, { freq: 3 }], ['Bubble', 1, { freq: 5 }], ['Cells', 2, { freq: 8 }], ['Checker', 3, { freq: 8 }],
  ['Circle', 4, {}], ['Clock', 5, {}], ['Clouds', 6, { freq: 2 }], ['Diffuse', 7, { freq: 60 }], ['Dots', 8, { freq: 12 }],
  ['DoubleWedge', 9, {}], ['Flux', 10, { freq: 3 }], ['FourWedges', 11, {}], ['Line', 12, {}], ['Moire', 13, { freq: 20 }],
  ['Pixelate', 14, { freq: 24 }], ['Plasma', 15, { freq: 3 }], ['Pointalize', 16, { freq: 30 }], ['Rectangle', 17, {}],
  ['Rings', 18, { freq: 8 }], ['Star', 19, { freq: 5 }], ['Stripes', 20, { freq: 10 }], ['Tiles', 21, { freq: 10 }],
  ['Weave', 22, { freq: 10 }], ['Wedge', 23, {}],
]
const WIPE_FS = HEAD + `uniform float u_p_mode, u_p_percent, u_p_soft, u_p_cx, u_p_cy, u_p_angle, u_p_freq, u_p_rot, u_p_seed, u_p_border, u_p_bhue, u_p_bsat, u_p_bbright, u_p_glow, u_p_invert, u_p_speed;
float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7)) + u_p_seed * 17.13) * 43758.5453); }
float vn(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f); return mix(mix(h21(i),h21(i+vec2(1.0,0.0)),f.x), mix(h21(i+vec2(0.0,1.0)),h21(i+vec2(1.0,1.0)),f.x), f.y); }
float fbm(vec2 p){ float a=0.5, s=0.0; for(int i=0;i<5;i++){ s+=a*vn(p); p*=2.03; a*=0.5; } return s; }
vec3 vor(vec2 p){ vec2 i=floor(p); float d=9.0; vec2 id=vec2(0.0); for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 g=vec2(float(x),float(y)); vec2 o=vec2(h21(i+g),h21(i+g+3.7)); float dd=length(g+o-fract(p)); if(dd<d){ d=dd; id=i+g; } } return vec3(d, id); }
// pattern value 0..1: pixels with a lower value disappear first
float pat(vec2 uv){
  float asp=u_res.x/u_res.y; vec2 c=vec2(u_p_cx,u_p_cy); vec2 q=uv-c; q.x*=asp;
  float a=u_p_rot*0.0174533; q=mat2(cos(a),sin(a),-sin(a),cos(a))*q;
  float r=length(q), th=atan(q.y,q.x), F=max(u_p_freq,0.5), m=u_p_mode;
  vec2 p=vec2(uv.x*asp,uv.y);
  if(m<0.5) return fbm(p*F);
  if(m<1.5){ vec3 v=vor(p*F); return clamp(v.x*1.2,0.0,1.0)*0.5+h21(v.yz)*0.5; }
  if(m<2.5) return h21(vor(p*F).yz);
  if(m<3.5){ vec2 g=floor(p*F); float ch=mod(g.x+g.y,2.0); return clamp((fract(p.x*F)+fract(p.y*F))*0.25+ch*0.5,0.0,1.0); }
  if(m<4.5) return clamp(r/0.8,0.0,1.0);
  if(m<5.5) return fract((th+3.14159)/6.28318 + 0.25);
  if(m<6.5) return fbm(p*F*0.7+vec2(0.0,u_time*0.05*u_p_speed));
  if(m<7.5) return h21(floor(uv*u_res/max(1.0,120.0/F)));
  if(m<8.5){ vec2 g=fract(p*F)-0.5; return clamp(length(g)/0.707,0.0,1.0); }
  if(m<9.5) return abs(th)/3.14159;
  if(m<10.5) return fbm(p*F+vec2(fbm(p*F+u_time*0.2*u_p_speed),fbm(p*F-u_time*0.2*u_p_speed))*1.5);
  if(m<11.5) return abs(mod(th,1.5708)-0.7854)/0.7854;
  if(m<12.5){ float an=u_p_angle*0.0174533; vec2 d=vec2(cos(an),sin(an)); vec2 uu=uv-0.5; uu.x*=asp; return clamp(dot(uu,d)/(0.5*(abs(d.x)*asp+abs(d.y)))*0.5+0.5,0.0,1.0); }
  if(m<13.5){ vec2 c2=c+vec2(0.17,0.11); vec2 q2=uv-c2; q2.x*=asp; return 0.5+0.5*sin(r*F*6.28)*sin(length(q2)*F*6.28); }
  if(m<14.5){ vec2 g=floor(uv*F*vec2(asp,1.0)); return h21(g); }
  if(m<15.5) return 0.5+0.25*(sin(p.x*F*3.0+u_time*u_p_speed)+sin((p.y*F*2.0+p.x*F)*1.3-u_time*u_p_speed*0.7));
  if(m<16.5) return h21(vor(p*F).yz)*0.85+vor(p*F).x*0.15;
  if(m<17.5) return clamp(max(abs(q.x)/asp*asp/0.9*1.0, abs(q.y)/0.5),0.0,1.0);
  if(m<18.5){ float k=r*F; return clamp((fract(k)+floor(k)/F*0.0)*0.6+mod(floor(k),2.0)*0.4,0.0,1.0); }
  if(m<19.5){ float n=max(3.0,floor(F)); float s=cos(3.14159/n)/cos(mod(th,6.28318/n)-3.14159/n); return clamp(r/(0.8*mix(0.55,1.0,s)),0.0,1.0); }
  if(m<20.5){ float an=u_p_angle*0.0174533; float t=dot(uv-0.5,vec2(-sin(an),cos(an)))*F; float lane=mod(floor(t),2.0); float x=dot(uv-0.5,vec2(cos(an),sin(an)))+0.5; return lane>0.5?x:1.0-x; }
  if(m<21.5){ vec2 g=floor(p*F); return h21(g)*0.8+0.2*fract(p.x*F); }
  if(m<22.5){ vec2 g=floor(p*F); float hz=mod(g.x+g.y,2.0); return hz>0.5? fract(p.x*F/4.0+g.y*0.25) : fract(p.y*F/4.0+g.x*0.25); }
  float an=u_p_angle*0.0174533; return fract((th-an)/6.28318+1.0);
}
void main(){
  vec4 o=T(u_orig,v_uv);
  float v=pat(v_uv); if(u_p_invert>0.5) v=1.0-v;
  float pr=u_p_percent/100.0; float sw=max(u_p_soft,0.001);
  float th=pr*(1.0+sw)-sw*0.5;               // so 0% = fully on, 100% = fully off with any softness
  float a=smoothstep(th-sw*0.5, th+sw*0.5, v);
  // border + glow on the wipe edge
  float e=1.0-smoothstep(0.0, max(u_p_border,0.0001), abs(v-th));
  e*=step(0.001,pr)*step(pr,0.999);
  vec3 bc=hsv2rgb(vec3(u_p_bhue/360.0,u_p_bsat,1.0))*u_p_bbright;
  vec3 col=o.rgb+bc*e*(1.0+u_p_glow);
  gl_FragColor=vec4(clamp(col,0.0,1.0), o.a*max(a, e*clamp(u_p_bbright,0.0,1.0)));
}`
for (const [name, mode, d] of WIPES) {
  EFFECTS.push({
    def: {
      type: `sx_wipe_${name.toLowerCase()}`, name: `S_Wipe${name}`, category: 'stylize',
      description: `Sapphire-style ${name} wipe transition. Keyframe Wipe Percent 0 → 100 to wipe the layer out.`,
      params: [
        P('percent', 'Wipe Percent', 0, 100, 0.1, 0), P('soft', 'Edge Softness', 0, 1, 0.01, 0.1),
        P('cx', 'Wipe Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Wipe Center Y', -0.5, 1.5, 0.001, 0.5),
        P('angle', 'Wipe Angle', -360, 360, 0.5, 0), P('rot', 'Rotate', -360, 360, 0.5, 0),
        P('freq', 'Frequency / Scale', 0.5, 100, 0.1, d.freq ?? 4), P('seed', 'Seed', 0, 100, 1, 0), P('speed', 'Speed', 0, 10, 0.01, 1),
        P('border', 'Border Width', 0, 0.3, 0.001, 0.02), P('bbright', 'Border Brightness', 0, 4, 0.01, 1),
        P('bhue', 'Border Hue', 0, 360, 1, 200), P('bsat', 'Border Saturation', 0, 1, 0.01, 0.4), P('glow', 'Edge Glow', 0, 4, 0.01, 0.5),
        P('invert', 'Invert', 0, 1, 1, 0),
      ],
    },
    passes: [{ input: 'orig', fs: WIPE_FS.replace('uniform float u_p_mode, ', 'uniform float ').split('u_p_mode').join(`${mode}.0`) }],
  })
}
EFFECTS.push({
  def: {
    type: 'sx_bcc_ripple_dissolve', name: 'BCC Ripple Dissolve', category: 'stylize',
    description: 'BCC Ripple Dissolve: the layer ripples like water while it dissolves away. Keyframe Completion 0 → 100.',
    params: [
      P('completion', 'Completion', 0, 100, 0.1, 0), P('amp', 'Ripple Amplitude', 0, 100, 0.5, 20), P('freq', 'Ripple Frequency', 0.5, 60, 0.1, 12),
      P('speed', 'Ripple Speed', -20, 20, 0.01, 4), P('cx', 'Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Center Y', -0.5, 1.5, 0.001, 0.5),
      P('dissolveScale', 'Dissolve Grain', 1, 200, 0.5, 40), P('soft', 'Dissolve Softness', 0, 1, 0.01, 0.25),
      P('fromCenter', 'Dissolve From Center', 0, 1, 0.01, 0.5), P('light', 'Ripple Light', 0, 2, 0.01, 0.4),
    ],
  },
  passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_completion, u_p_amp, u_p_freq, u_p_speed, u_p_cx, u_p_cy, u_p_dissolveScale, u_p_soft, u_p_fromCenter, u_p_light;
    float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float vn(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f); return mix(mix(h21(i),h21(i+vec2(1.0,0.0)),f.x), mix(h21(i+vec2(0.0,1.0)),h21(i+vec2(1.0,1.0)),f.x), f.y); }
    void main(){
      float pr=u_p_completion/100.0; float asp=u_res.x/u_res.y;
      vec2 q=v_uv-vec2(u_p_cx,u_p_cy); q.x*=asp; float r=length(q);
      float env=sin(pr*3.14159);                    // ripples peak mid-transition
      float w=sin(r*u_p_freq*6.28318 - u_time*u_p_speed*6.28318);
      vec2 dirv = r>1e-4 ? q/r : vec2(0.0); dirv.x/=asp;
      vec2 uv=v_uv + dirv*w*u_p_amp*env/u_res.y;
      vec4 c=T(u_orig,uv);
      c.rgb=clamp(c.rgb + cos(r*u_p_freq*6.28318 - u_time*u_p_speed*6.28318)*u_p_light*0.25*env, 0.0, 1.0);
      float n=vn(v_uv*u_res/max(1.0,400.0/u_p_dissolveScale))*0.7+vn(v_uv*u_res/12.0)*0.3;
      float v=mix(n, 1.0-clamp(r/0.8,0.0,1.0), u_p_fromCenter*0.6);
      float sw=max(u_p_soft,0.001); float th=pr*(1.0+sw)-sw*0.5;
      float a=smoothstep(th-sw*0.5, th+sw*0.5, v);
      gl_FragColor=vec4(c.rgb, c.a*a);
    }` }],
})

// ------------------------------------------------------------- Pro batch 1: AE-style controls for 15 BCC / Sapphire looks
const NZ = `
float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f); return mix(mix(h21(i),h21(i+vec2(1.0,0.0)),f.x), mix(h21(i+vec2(0.0,1.0)),h21(i+vec2(1.0,1.0)),f.x), f.y); }
float sn(float t, float seed){ return vn(vec2(t, seed*7.31))*2.0-1.0; }
vec4 edgeSample(sampler2D tx, vec2 uv, float mode){
  if (mode < 0.5) { if (uv.x<0.0||uv.y<0.0||uv.x>1.0||uv.y>1.0) return vec4(0.0); return T(tx,uv); } // black / transparent
  if (mode < 1.5) return T(tx, fract(uv));                                                              // wrap
  vec2 r = 1.0 - abs(mod(uv, 2.0) - 1.0); return T(tx, r);                                              // reflect
}`
// camera-shake shader shared by S_Shake / BCC Camera Shake (with shutter motion blur)
const SHAKE_FS = HEAD + NZ + `uniform float u_p_amp, u_p_freq, u_p_ampX, u_p_ampY, u_p_ampZ, u_p_ampRot, u_p_relX, u_p_relY, u_p_relZ, u_p_relRot, u_p_seed, u_p_mb, u_p_shutter, u_p_samples, u_p_edge, u_p_cx, u_p_cy, u_p_scale;
vec2 shakeUV(vec2 uv, float t){
  float f = u_p_freq;
  vec2 off = vec2(sn(t*f*u_p_relX, u_p_seed+1.0)*u_p_ampX, sn(t*f*u_p_relY, u_p_seed+2.0)*u_p_ampY) * u_p_amp;
  float z = 1.0 + sn(t*f*u_p_relZ, u_p_seed+3.0)*u_p_ampZ*u_p_amp*0.01;
  float a = sn(t*f*u_p_relRot, u_p_seed+4.0)*u_p_ampRot*u_p_amp*0.0174533*0.1;
  float asp = u_res.x/u_res.y; vec2 c = vec2(u_p_cx, u_p_cy);
  vec2 q = uv - c; q.x *= asp; q = mat2(cos(a),sin(a),-sin(a),cos(a))*q; q.x /= asp;
  return c + q/(z*max(u_p_scale,0.05)) - off/u_res;
}
void main(){
  float N = u_p_mb > 0.5 ? max(1.0, u_p_samples) : 1.0;
  vec4 acc = vec4(0.0);
  for (int i=0;i<32;i++){ if (float(i)>=N) break;
    float t = u_time + (N>1.0 ? (float(i)/(N-1.0)-0.5) * (u_p_shutter/360.0) / 30.0 : 0.0);
    acc += edgeSample(u_orig, shakeUV(v_uv, t), u_p_edge); }
  gl_FragColor = acc / N;
}`
const shakeParams = (amp: number, freq: number) => [
  P('amp', 'Amplitude', 0, 200, 0.1, amp), P('freq', 'Frequency', 0, 60, 0.01, freq),
  P('ampX', 'Amp X', 0, 4, 0.01, 1), P('ampY', 'Amp Y', 0, 4, 0.01, 1), P('ampZ', 'Amp Z (Zoom)', 0, 4, 0.01, 0.3), P('ampRot', 'Amp Rotate', 0, 4, 0.01, 0.5),
  P('relX', 'Rel Freq X', 0, 4, 0.01, 1), P('relY', 'Rel Freq Y', 0, 4, 0.01, 1.13), P('relZ', 'Rel Freq Z', 0, 4, 0.01, 0.8), P('relRot', 'Rel Freq Rotate', 0, 4, 0.01, 0.9),
  P('seed', 'Seed', 0, 1000, 1, 0), P('scale', 'Scale', 0.5, 3, 0.001, 1), P('cx', 'Shake Center X', 0, 1, 0.001, 0.5), P('cy', 'Shake Center Y', 0, 1, 0.001, 0.5),
  P('edge', 'Edge Mode (0 Black · 1 Wrap · 2 Reflect)', 0, 2, 1, 2),
  P('mb', 'Motion Blur', 0, 1, 1, 1), P('samples', 'Mb Samples', 2, 32, 1, 12), P('shutter', 'Mb Shutter Angle', 0, 720, 1, 180),
]
const GLOWPASS = (thrKey = 'thr') => HEAD + `uniform float u_p_${thrKey}, u_p_gamma, u_p_fromSrc;
void main(){ vec4 c=T(u_orig,v_uv); float l=luma(c.rgb); float b=pow(smoothstep(u_p_${thrKey}, 1.0, l), max(u_p_gamma,0.05));
  gl_FragColor=vec4(c.rgb*b, b); }`
EFFECTS.push(
  { def: { type: 'pro_s_shake', name: 'S_Shake', category: 'motion', description: 'Sapphire S_Shake: random camera shake with per-axis amplitude/frequency, zoom & rotate shake, edge modes and shutter motion blur.', params: shakeParams(10, 6) },
    passes: [{ input: 'orig', fs: SHAKE_FS }] },
  { def: { type: 'pro_bcc_camera_shake', name: 'BCC Camera Shake', category: 'motion', description: 'BCC Camera Shake: hand-held / impact shake with position, rotation and zoom, motion blur and edge handling.', params: shakeParams(7, 4) },
    passes: [{ input: 'orig', fs: SHAKE_FS }] },
  { def: { type: 'pro_s_glow', name: 'S_Glow', category: 'lighting', heavy: true, description: 'Sapphire S_Glow: wide multi-scale glow from bright areas.',
      params: [P('thr', 'Threshold', 0, 1, 0.01, 0.4), P('gamma', 'Threshold Gamma', 0.1, 4, 0.01, 1), P('bright', 'Brightness', 0, 8, 0.01, 1), P('width', 'Width', 0, 2, 0.01, 0.3),
        P('wx', 'Width X', 0, 4, 0.01, 1), P('wy', 'Width Y', 0, 4, 0.01, 1), P('hue', 'Color Hue', 0, 360, 1, 0), P('sat', 'Color Saturation', 0, 1, 0.01, 0), P('fromSrc', 'Color From Source', 0, 1, 0.01, 1),
        P('combine', 'Combine (0 Screen · 1 Add)', 0, 1, 1, 0), P('only', 'Glow Only', 0, 1, 1, 0)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: GLOWPASS() },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => (p.width ?? 0.3) * (p.wx ?? 1) * 40 },
      { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.width ?? 0.3) * (p.wy ?? 1) * 40 },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => (p.width ?? 0.3) * (p.wx ?? 1) * 160 },
      { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.width ?? 0.3) * (p.wy ?? 1) * 160 },
      { input: 2, aux: 4, fs: HEAD + `uniform float u_p_bright, u_p_hue, u_p_sat, u_p_fromSrc, u_p_combine, u_p_only;
        void main(){ vec4 o=T(u_orig,v_uv); vec3 t=T(u_tex,v_uv).rgb, a=T(u_aux,v_uv).rgb;
          vec3 g_lin=pow((t*0.55+a*0.9)*u_p_bright,vec3(2.2)); vec3 base_lin=pow(o.rgb,vec3(2.2));
          vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); float l=dot(g_lin,vec3(0.2126,0.7152,0.0722));
          vec3 mono=vec3(l)*tint; vec3 tinted=g_lin*mix(vec3(1.0),tint,u_p_sat); vec3 g_col=mix(mono*1.2,tinted,u_p_fromSrc);
          vec3 b=u_p_only>0.5?vec3(0.0):base_lin; vec3 r_lin=u_p_combine>0.5?b+g_col:1.0-(1.0-b)*(1.0-clamp(g_col,0.0,1.0));
          float d=(fract(sin(dot(v_uv.xy,vec2(12.9898,78.233)))*43758.5453)-0.5)/255.0; r_lin+=d;
          vec3 r_srgb=pow(clamp(r_lin,0.0,1.0),vec3(1.0/2.2)); float ga=clamp(dot(g_col,vec3(0.2126,0.7152,0.0722)),0.0,1.0);
          float oa=max(o.a,ga); gl_FragColor=vec4(r_srgb,oa); }` },
    ] },
  { def: { type: 'pro_bcc_glow', name: 'BCC Glow', category: 'lighting', heavy: true, description: 'BCC Glow: threshold glow with radius, intensity, colour, aspect and blend mode.',
      params: [P('thr', 'Glow Threshold', 0, 1, 0.01, 0.5), P('gamma', 'Threshold Softness', 0.1, 4, 0.01, 1), P('radius', 'Glow Radius', 0, 120, 0.5, 20), P('aspect', 'Aspect Ratio', 0.1, 4, 0.01, 1),
        P('intensity', 'Glow Intensity', 0, 8, 0.01, 1.2), P('hue', 'Glow Color Hue', 0, 360, 1, 40), P('sat', 'Glow Color Saturation', 0, 1, 0.01, 0), P('fromSrc', 'Use Source Color', 0, 1, 0.01, 1),
        P('combine', 'Blend (0 Screen · 1 Add)', 0, 1, 1, 0), P('only', 'Show Glow Only', 0, 1, 1, 0)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: GLOWPASS() },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => (p.radius ?? 20) * (p.aspect ?? 1) * 0.5 },
      { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.radius ?? 20) / Math.max(0.1, p.aspect ?? 1) * 0.5 },
      { input: 'orig', aux: 2, fs: HEAD + `uniform float u_p_intensity, u_p_hue, u_p_sat, u_p_fromSrc, u_p_combine, u_p_only;
        void main(){ vec4 o=T(u_orig,v_uv); vec3 g=T(u_aux,v_uv).rgb*u_p_intensity*1.6; vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0));
          g=mix(vec3(luma(g))*tint,g*mix(vec3(1.0),tint,u_p_sat),u_p_fromSrc); vec3 base=u_p_only>0.5?vec3(0.0):o.rgb;
          vec3 r=u_p_combine>0.5?base+g:1.0-(1.0-base)*(1.0-clamp(g,0.0,1.0)); gl_FragColor=vec4(clamp(r,0.0,1.0),max(o.a,clamp(luma(g),0.0,1.0))); }` },
    ] },
  { def: { type: 'pro_s_lensflare', name: 'S_LensFlare', category: 'lighting', description: 'Sapphire S_LensFlare: procedural flare with glow, rays, streak, ring and ghost chain.',
      params: [P('x', 'Flare Pos X', -0.5, 1.5, 0.001, 0.7), P('y', 'Flare Pos Y', -0.5, 1.5, 0.001, 0.3), P('bright', 'Brightness', 0, 4, 0.01, 1), P('scale', 'Scale', 0.1, 4, 0.01, 1),
        P('hue', 'Flare Color Hue', 0, 360, 1, 30), P('sat', 'Flare Color Saturation', 0, 1, 0.01, 0.6), P('glow', 'Glow Brightness', 0, 4, 0.01, 1), P('rays', 'Ray Brightness', 0, 4, 0.01, 0.6),
        P('nrays', 'Ray Count', 2, 24, 1, 12), P('streak', 'Streak Brightness', 0, 4, 0.01, 1), P('streakAng', 'Streak Angle', -180, 180, 0.5, 0), P('ring', 'Ring Brightness', 0, 4, 0.01, 0.4),
        P('ghosts', 'Ghost Brightness', 0, 4, 0.01, 0.8), P('rotate', 'Rotate', -360, 360, 0.5, 0)] },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_x, u_p_y, u_p_bright, u_p_scale, u_p_hue, u_p_sat, u_p_glow, u_p_rays, u_p_nrays, u_p_streak, u_p_streakAng, u_p_ring, u_p_ghosts, u_p_rotate;
      void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 L=vec2(u_p_x,u_p_y); vec2 d=v_uv-L; d.x*=asp; float r=length(d)/u_p_scale; float th=atan(d.y,d.x)+u_p_rotate*0.0174533;
        vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); vec3 col=vec3(0.0);
        col+=tint*u_p_glow*exp(-r*9.0)*1.2 + vec3(1.0)*u_p_glow*exp(-r*40.0);
        col+=tint*u_p_rays*pow(abs(cos(th*u_p_nrays*0.5)),8.0)*exp(-r*5.0);
        float sa=u_p_streakAng*0.0174533; vec2 sd=vec2(cos(sa),sin(sa)); float along=abs(dot(d,sd)), across=abs(dot(d,vec2(-sd.y,sd.x)));
        col+=mix(tint,vec3(0.6,0.8,1.0),0.5)*u_p_streak*exp(-across*80.0/u_p_scale)*exp(-along*2.0/u_p_scale);
        col+=tint*u_p_ring*(1.0-smoothstep(0.0,0.03,abs(r-0.35)))*0.6;
        vec2 axis=vec2(0.5)-L; for(int i=1;i<=5;i++){ float fi=float(i); vec2 gp=L+axis*(fi*0.45); vec2 gd=v_uv-gp; gd.x*=asp; float gr=length(gd)/u_p_scale;
          float sz=0.02+0.03*fract(fi*0.37); col+=hsv2rgb(vec3(fract(u_p_hue/360.0+fi*0.13),0.6,1.0))*u_p_ghosts*0.35*(1.0-smoothstep(0.0,sz,gr)); }
        vec3 outCol=o.rgb+col*u_p_bright;
        gl_FragColor=vec4(clamp(outCol,0.0,1.0),o.a); }` }] },
  { def: { type: 'pro_s_rays', name: 'S_Rays', category: 'lighting', heavy: true, description: 'Sapphire S_Rays: volumetric light rays streaming from bright areas away from a center point.',
      params: [P('cx', 'Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Center Y', -0.5, 1.5, 0.001, 0.4), P('length', 'Ray Length', 0, 1, 0.005, 0.4), P('bright', 'Brightness', 0, 6, 0.01, 1),
        P('thr', 'Threshold', 0, 1, 0.01, 0.5), P('gamma', 'Threshold Gamma', 0.1, 4, 0.01, 1), P('fromSrc', 'Color From Source', 0, 1, 0.01, 1), P('hue', 'Color Hue', 0, 360, 1, 45), P('sat', 'Color Saturation', 0, 1, 0.01, 0.3),
        P('only', 'Rays Only', 0, 1, 1, 0)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: GLOWPASS() },
      { scale: 0.5, fs: HEAD + `uniform float u_p_cx, u_p_cy, u_p_length;
        void main(){ vec2 c=vec2(u_p_cx,u_p_cy); vec4 acc=vec4(0.0); float w=0.0; for(int i=0;i<32;i++){ float t=float(i)/31.0; float k=1.0-u_p_length*t; float wt=exp(-6.0*(t-0.5)*(t-0.5)); vec4 s=T(u_tex,c+(v_uv-c)*k); s.rgb=vec3(pow(s.r,2.2),pow(s.g,2.2),pow(s.b,2.2)); acc+=s*wt; w+=wt; } vec3 res=acc.rgb/w; res=vec3(pow(res.r,1.0/2.2),pow(res.g,1.0/2.2),pow(res.b,1.0/2.2)); gl_FragColor=vec4(clamp(res,0.0,1.0),acc.a/w); }` },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_bright, u_p_fromSrc, u_p_hue, u_p_sat, u_p_only;
        void main(){ vec4 o=T(u_orig,v_uv); vec4 g4=T(u_aux,v_uv); vec3 g=g4.rgb*u_p_bright*2.0; vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); float gLuma=luma(g); g=mix(vec3(gLuma)*tint,g,u_p_fromSrc); vec3 base=u_p_only>0.5?vec3(0.0):o.rgb; vec3 baseLin=vec3(pow(base.r,2.2),pow(base.g,2.2),pow(base.b,2.2)); vec3 gClamped=clamp(g,0.0,1.0); vec3 gLin=vec3(pow(gClamped.r,2.2),pow(gClamped.g,2.2),pow(gClamped.b,2.2)); vec3 resultLin=1.0-(1.0-baseLin)*(1.0-gLin); vec3 result=vec3(pow(resultLin.r,1.0/2.2),pow(resultLin.g,1.0/2.2),pow(resultLin.b,1.0/2.2)); float dither=(fract(sin(dot(v_uv,vec2(12.9898,78.233)))*43758.5453)-0.5)*0.0039; result+=dither; float alpha=max(o.a,clamp(gLuma,0.0,1.0)); gl_FragColor=vec4(clamp(result,0.0,1.0),alpha); }` },
    ] },
  { def: { type: 'pro_s_lightleak', name: 'S_LightLeak', category: 'lighting', description: 'Sapphire S_LightLeak: organic film light leaks drifting over the frame.',
      params: [P('bright', 'Brightness', 0, 4, 0.01, 1), P('hue', 'Leak Color Hue', 0, 360, 1, 25), P('sat', 'Leak Saturation', 0, 1, 0.01, 0.85), P('hue2', 'Second Color Hue', 0, 360, 1, 340),
        P('cx', 'Position X', -0.5, 1.5, 0.001, 0.15), P('cy', 'Position Y', -0.5, 1.5, 0.001, 0.2), P('scale', 'Scale', 0.1, 4, 0.01, 1), P('rotate', 'Rotate', -360, 360, 0.5, 30),
        P('speed', 'Animate Speed', 0, 5, 0.01, 0.5), P('detail', 'Detail', 0, 1, 0.01, 0.5), P('seed', 'Seed', 0, 1000, 1, 0), P('combine', 'Combine (0 Screen · 1 Add)', 0, 1, 1, 0)] },
    passes: [{ input: 'orig', fs: HEAD + NZ + `uniform float u_p_bright, u_p_hue, u_p_sat, u_p_hue2, u_p_cx, u_p_cy, u_p_scale, u_p_rotate, u_p_speed, u_p_detail, u_p_seed, u_p_combine;
      void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 q=v_uv-vec2(u_p_cx,u_p_cy); q.x*=asp; float a=u_p_rotate*0.0174533; q=mat2(cos(a),sin(a),-sin(a),cos(a))*q; q/=u_p_scale;
        float t=u_time*u_p_speed+u_p_seed; float n=vn(q*2.0+vec2(t*0.3,-t*0.2))*0.6+vn(q*5.0-t*0.4)*0.4*u_p_detail;
        float shape=exp(-pow(length(q*vec2(0.6,1.4)),1.6)*2.2)*(0.5+n);
        vec3 c1=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)), c2=hsv2rgb(vec3(u_p_hue2/360.0,u_p_sat,1.0)); vec3 L=mix(c2,c1,smoothstep(0.2,0.9,shape))*shape*u_p_bright;
        vec3 r=u_p_combine>0.5?o.rgb+L:1.0-(1.0-o.rgb)*(1.0-clamp(L,0.0,1.0)); gl_FragColor=vec4(clamp(r,0.0,1.0),o.a); }` }] },
  { def: { type: 'pro_s_filmeffect', name: 'S_FilmEffect', category: 'stylize', description: 'Sapphire S_FilmEffect: grain, dust, hairs, scratches, flicker, jitter, colour fade, sepia and vignette.',
      params: [P('grain', 'Grain', 0, 1, 0.01, 0.25), P('grainSize', 'Grain Size', 0.5, 6, 0.01, 1.5), P('dust', 'Dust', 0, 1, 0.01, 0.3), P('hairs', 'Hairs', 0, 1, 0.01, 0.2), P('scratches', 'Scratches', 0, 1, 0.01, 0.3),
        P('flicker', 'Flicker', 0, 1, 0.01, 0.2), P('jitter', 'Jitter (px)', 0, 20, 0.1, 1.5), P('fade', 'Color Fade', 0, 1, 0.01, 0.2), P('sepia', 'Sepia', 0, 1, 0.01, 0.15),
        P('vignette', 'Vignette', 0, 1, 0.01, 0.35), P('sat', 'Saturation', 0, 2, 0.01, 0.9), P('blur', 'Blur (px)', 0, 4, 0.01, 0.4), P('seed', 'Seed', 0, 1000, 1, 0), P('rate', 'Frame Rate (damage)', 1, 60, 1, 24)] },
    passes: [{ input: 'orig', fs: HEAD + NZ + `uniform float u_p_grain, u_p_grainSize, u_p_dust, u_p_hairs, u_p_scratches, u_p_flicker, u_p_jitter, u_p_fade, u_p_sepia, u_p_vignette, u_p_sat, u_p_blur, u_p_seed, u_p_rate;
      void main(){ float fr=floor(u_time*u_p_rate)+u_p_seed*13.0; vec2 px=1.0/u_res;
        vec2 uv=v_uv+vec2(0.0,(h21(vec2(fr,1.0))-0.5)*u_p_jitter)*px;
        vec4 o=T(u_orig,uv); if(u_p_blur>0.01){ o=(o*2.0+T(u_orig,uv+vec2(px.x,0.0)*u_p_blur)+T(u_orig,uv-vec2(px.x,0.0)*u_p_blur)+T(u_orig,uv+vec2(0.0,px.y)*u_p_blur)+T(u_orig,uv-vec2(0.0,px.y)*u_p_blur))/6.0; }
        vec3 c=o.rgb; float l=luma(c); c=mix(vec3(l),c,u_p_sat); c=mix(c,vec3(l)*vec3(1.07,0.87,0.62),u_p_sepia); c=mix(c,c*0.85+0.1,u_p_fade);
        c*=1.0+(h21(vec2(fr,2.0))-0.5)*u_p_flicker*0.5;
        c+=(h21(floor(v_uv*u_res/u_p_grainSize)+fr)-0.5)*u_p_grain*0.4;
        float sx=h21(vec2(fr,3.0)); if(u_p_scratches>0.0 && h21(vec2(fr,4.0))<u_p_scratches) c=mix(c,vec3(0.95),(1.0-smoothstep(0.0,1.5*px.x,abs(v_uv.x-sx)))*0.7);
        for(int i=0;i<6;i++){ float fi=float(i); vec2 dp=vec2(h21(vec2(fr,fi+5.0)),h21(vec2(fr,fi+11.0))); float on=step(h21(vec2(fr,fi+17.0)),u_p_dust); vec2 dd=(v_uv-dp)*u_res; c=mix(c,vec3(0.05),on*(1.0-smoothstep(1.0,3.0,length(dd)))); }
        if(h21(vec2(fr,23.0))<u_p_hairs){ vec2 hp=vec2(h21(vec2(fr,29.0)),h21(vec2(fr,31.0))); vec2 hd=(v_uv-hp)*u_res; float curve=hd.y-sin(hd.x*0.05)*12.0; c=mix(c,vec3(0.08),(1.0-smoothstep(0.5,1.5,abs(curve)))*step(abs(hd.x),70.0)); }
        float vg=1.0-u_p_vignette*smoothstep(0.35,0.95,length((v_uv-0.5)*vec2(1.1,1.0))*1.3);
        gl_FragColor=vec4(clamp(c*vg,0.0,1.0),o.a); }` }] },
  { def: { type: 'pro_bcc_film_damage', name: 'BCC Film Damage', category: 'stylize', description: 'BCC Film Damage: grain, dirt, scratches, hair, flicker, jitter, vignette, tint and blur.',
      params: [P('grain', 'Grain Amount', 0, 1, 0.01, 0.4), P('grainSize', 'Grain Size', 0.5, 6, 0.01, 2), P('dust', 'Dirt Amount', 0, 1, 0.01, 0.5), P('hairs', 'Hair Amount', 0, 1, 0.01, 0.35), P('scratches', 'Scratch Amount', 0, 1, 0.01, 0.5),
        P('flicker', 'Flicker Amount', 0, 1, 0.01, 0.35), P('jitter', 'Jitter (px)', 0, 20, 0.1, 3), P('fade', 'Fade', 0, 1, 0.01, 0.3), P('sepia', 'Tint (Sepia)', 0, 1, 0.01, 0.35),
        P('vignette', 'Vignette', 0, 1, 0.01, 0.5), P('sat', 'Saturation', 0, 2, 0.01, 0.75), P('blur', 'Blur (px)', 0, 4, 0.01, 0.8), P('seed', 'Random Seed', 0, 1000, 1, 0), P('rate', 'Damage Rate', 1, 60, 1, 18)] },
    passes: [{ input: 'orig', fs: '' }] },
  { def: { type: 'pro_s_digitaldamage', name: 'S_DigitalDamage', category: 'stylize', description: 'Sapphire S_DigitalDamage: corrupted video blocks, line shifts, colour bleed and compression artefacts.',
      params: [P('amount', 'Damage', 0, 1, 0.01, 0.4), P('block', 'Block Size', 2, 120, 0.5, 24), P('lineShift', 'Line Shift', 0, 1, 0.01, 0.4), P('bleed', 'Color Bleed', 0, 1, 0.01, 0.4),
        P('quant', 'Compression', 0, 1, 0.01, 0.3), P('rate', 'Change Rate', 0.5, 60, 0.1, 12), P('seed', 'Seed', 0, 1000, 1, 0)] },
    passes: [{ input: 'orig', fs: HEAD + NZ + `uniform float u_p_amount, u_p_block, u_p_lineShift, u_p_bleed, u_p_quant, u_p_rate, u_p_seed;
      void main(){ float fr=floor(u_time*u_p_rate)+u_p_seed*7.0; vec2 bs=vec2(u_p_block)/u_res; vec2 cell=floor(v_uv/bs); vec2 uv=v_uv;
        float hit=step(1.0-u_p_amount*0.6,h21(cell+fr));
        uv+=hit*(vec2(h21(cell+fr+1.0),h21(cell+fr+2.0))-0.5)*bs*4.0;
        float line=floor(v_uv.y*u_res.y/3.0); uv.x+=step(1.0-u_p_lineShift*0.3,h21(vec2(line,fr)))*(h21(vec2(line,fr+5.0))-0.5)*0.1*u_p_amount;
        vec2 offset = vec2(u_p_bleed * 0.01 * hit, 0.0); vec3 c = vec3(T(u_orig, uv + offset).r, T(u_orig, uv).g, T(u_orig, uv - offset).b);
        if (hit > 0.5 && u_p_quant > 0.0) { float q = mix(32.0, 4.0, u_p_quant); float noise = fract(sin(dot(v_uv, vec2(12.9898, 78.233))) * 43758.5453); c = floor(c * q + noise) / q; }
        gl_FragColor = vec4(c, T(u_orig, v_uv).a); }` }] },
  { def: { type: 'pro_bcc_cross_glitch', name: 'BCC Cross Glitch', category: 'stylize', description: 'BCC Cross Glitch: horizontal and vertical block displacement, RGB separation, scan lines and noise.',
      params: [P('amount', 'Glitch Amount', 0, 1, 0.01, 0.5), P('blockH', 'Block Height (px)', 2, 200, 0.5, 30), P('blockW', 'Block Width (px)', 2, 400, 0.5, 120), P('dispH', 'Horizontal Displace', 0, 1, 0.01, 0.4),
        P('dispV', 'Vertical Displace', 0, 1, 0.01, 0.15), P('split', 'Color Split (px)', 0, 60, 0.5, 10), P('scan', 'Scan Lines', 0, 1, 0.01, 0.2), P('noise', 'Noise', 0, 1, 0.01, 0.15),
        P('rate', 'Glitch Rate', 0.5, 60, 0.1, 10), P('seed', 'Random Seed', 0, 1000, 1, 0)] },
    passes: [{ input: 'orig', fs: HEAD + NZ + `uniform float u_p_amount, u_p_blockH, u_p_blockW, u_p_dispH, u_p_dispV, u_p_split, u_p_scan, u_p_noise, u_p_rate, u_p_seed;
      void main(){ float fr=floor(u_time*u_p_rate)+u_p_seed*3.0; vec2 p=v_uv*u_res; vec2 uv=v_uv;
        float row=floor(p.y/u_p_blockH), col=floor(p.x/u_p_blockW);
        float hr=step(1.0-u_p_amount*0.5,h21(vec2(row,fr))); uv.x+=hr*(h21(vec2(row,fr+1.0))-0.5)*u_p_dispH*0.4;
        float hc=step(1.0-u_p_amount*0.3,h21(vec2(col,fr+9.0))); uv.y+=hc*(h21(vec2(col,fr+3.0))-0.5)*u_p_dispV*0.4;
        float sp=u_p_split*(hr+hc*0.5)/u_res.x;
        vec3 c=vec3(T(u_orig,uv+vec2(sp,0.0)).r,T(u_orig,uv).g,T(u_orig,uv-vec2(sp,0.0)).b);
        c*=1.0-u_p_scan*0.35*step(0.5,fract(p.y*0.5)); c+=(h21(p+fr)-0.5)*u_p_noise*0.5*(hr+0.2);
        gl_FragColor=vec4(clamp(c,0.0,1.0),T(u_orig,v_uv).a); }` }] },
  { def: { type: 'pro_bcc_prism', name: 'BCC Prism', category: 'stylize', description: 'BCC Prism: spectral prism separation (rainbow or RGB), radial or directional, with saturation and blend.',
      params: [P('amount', 'Prism Amount (px)', 0, 120, 0.1, 12), P('angle', 'Angle', -360, 360, 0.5, 0), P('radial', 'Mode (0 Directional · 1 Radial)', 0, 1, 1, 1),
        P('rainbow', 'Spectrum (0 RGB · 1 Rainbow)', 0, 1, 1, 1), P('cx', 'Center X', 0, 1, 0.001, 0.5), P('cy', 'Center Y', 0, 1, 0.001, 0.5), P('sat', 'Saturation', 0, 2, 0.01, 1), P('mix', 'Blend with Original', 0, 1, 0.01, 1)] },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_angle, u_p_radial, u_p_rainbow, u_p_cx, u_p_cy, u_p_sat, u_p_mix;
      void main(){ vec4 o=T(u_orig,v_uv); vec2 dir; if(u_p_radial>0.5){ dir=v_uv-vec2(u_p_cx,u_p_cy); } else { float a=u_p_angle*0.0174533; dir=vec2(cos(a),sin(a))*0.5; }
        vec2 stp=dir*u_p_amount/u_res.x*2.0; vec3 acc=vec3(0.0), w=vec3(0.0);
        for(int i=0;i<16;i++){ float t=float(i)/15.0-0.5; vec3 sc = u_p_rainbow>0.5 ? clamp(abs(fract(t+0.5+vec3(0.0,0.667,0.333))*6.0-3.0)-1.0,0.0,1.0) : vec3(step(t,-0.17), step(-0.17,t)*step(t,0.17), step(0.17,t));
          acc+=T(u_orig,v_uv+stp*t).rgb*sc; w+=sc; }
        vec3 c=acc/max(w,vec3(0.001)); float l=luma(c); c=mix(vec3(l),c,u_p_sat);
        gl_FragColor=vec4(mix(o.rgb,clamp(c,0.0,1.0),u_p_mix),o.a); }` }] },
  { def: { type: 'pro_s_rackdefocus', name: 'S_RackDefocus', category: 'stylize', heavy: true, description: 'Sapphire S_RackDefocus: lens defocus with bokeh highlights, iris shape and aspect.',
      params: [P('amount', 'Defocus', 0, 80, 0.1, 10), P('bokeh', 'Bokeh Brightness', 0, 6, 0.01, 1.5), P('thr', 'Bokeh Threshold', 0, 1, 0.01, 0.7), P('blades', 'Iris Sides (0 = round)', 0, 9, 1, 0),
        P('aspect', 'Aspect', 0.25, 4, 0.01, 1), P('mix', 'Mix with Original', 0, 1, 0.01, 1)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `uniform float u_p_thr, u_p_bokeh; void main(){ vec4 c=T(u_orig,v_uv); float h=smoothstep(u_p_thr,1.0,luma(c.rgb)); gl_FragColor=vec4(c.rgb*(1.0+u_p_bokeh*h)/(1.0+u_p_bokeh*0.35),c.a); }` },
      { scale: 0.5, radius: p => (p.amount ?? 10) * 0.5, fs: HEAD + `uniform float u_p_blades, u_p_aspect;
        void main(){ vec2 px=1.0/u_res; vec4 acc=vec4(0.0); float N=max(3.0,u_p_blades);
          for(int i=0;i<96;i++){ float fi=float(i); float r=sqrt((fi+0.5)/96.0); float th=fi*2.39996323;
            if(u_p_blades>2.5){ float seg=6.2831853/N; float a=mod(th,seg)-seg*0.5; r*=cos(seg*0.5)/cos(a); }
            acc+=T(u_tex, v_uv+vec2(cos(th)*u_p_aspect,sin(th))*r*u_radius*px); }
          gl_FragColor=acc/96.0; }` },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_mix, u_p_bokeh; void main(){ vec4 o=T(u_orig,v_uv), b=T(u_aux,v_uv); b.rgb*=(1.0+u_p_bokeh*0.35)/(1.0+u_p_bokeh*0.12); gl_FragColor=vec4(mix(o.rgb,clamp(b.rgb,0.0,1.0),u_p_mix),mix(o.a,b.a,u_p_mix)); }` },
    ] },
  { def: { type: 'pro_s_vignette', name: 'S_Vignette', category: 'stylize', description: 'Sapphire S_Vignette: shaped vignette with size, softness, center, rotation, colour and darken/colorize modes.',
      params: [P('amount', 'Amount', 0, 1, 0.01, 0.6), P('size', 'Size', 0, 2, 0.01, 0.75), P('sx', 'Size X', 0.1, 4, 0.01, 1), P('sy', 'Size Y', 0.1, 4, 0.01, 1), P('soft', 'Softness', 0, 1, 0.01, 0.5),
        P('cx', 'Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Center Y', -0.5, 1.5, 0.001, 0.5), P('rotate', 'Rotate', -360, 360, 0.5, 0),
        P('hue', 'Color Hue', 0, 360, 1, 0), P('sat', 'Color Saturation', 0, 1, 0.01, 0), P('bright', 'Color Brightness', 0, 1, 0.01, 0), P('mode', 'Mode (0 Darken · 1 Color · 2 Blur-ish)', 0, 2, 1, 0)] },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_size, u_p_sx, u_p_sy, u_p_soft, u_p_cx, u_p_cy, u_p_rotate, u_p_hue, u_p_sat, u_p_bright, u_p_mode;
      void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 q=v_uv-vec2(u_p_cx,u_p_cy); q.x*=asp; float a=u_p_rotate*0.0174533; q=mat2(cos(a),sin(a),-sin(a),cos(a))*q; q/=vec2(u_p_sx,u_p_sy);
        float d=length(q)/max(u_p_size*0.7,0.01); float v=smoothstep(1.0-u_p_soft,1.0+u_p_soft*0.5,d)*u_p_amount;
        vec3 col=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,u_p_bright)); vec3 c=o.rgb;
        if(u_p_mode<0.5) c=mix(c,c*col,v); else if(u_p_mode<1.5) c=mix(c,col,v); else { vec3 b=(T(u_orig,v_uv+vec2(0.004,0.0)).rgb+T(u_orig,v_uv-vec2(0.004,0.0)).rgb+T(u_orig,v_uv+vec2(0.0,0.004)).rgb+T(u_orig,v_uv-vec2(0.0,0.004)).rgb)*0.25; c=mix(c,b*0.8,v); }
        gl_FragColor=vec4(c,o.a); }` }] },
  { def: { type: 'pro_s_huesatbright', name: 'S_HueSatBright', category: 'color', description: 'Sapphire S_HueSatBright: hue shift, saturation and brightness scale with gamma and per-channel scale.',
      params: [P('hue', 'Shift Hue', -1, 1, 0.001, 0), P('sat', 'Scale Sat', 0, 4, 0.01, 1), P('bright', 'Scale Bright', 0, 4, 0.01, 1), P('gamma', 'Gamma', 0.1, 4, 0.01, 1),
        P('r', 'Scale Red', 0, 4, 0.01, 1), P('g', 'Scale Green', 0, 4, 0.01, 1), P('b', 'Scale Blue', 0, 4, 0.01, 1), P('offset', 'Offset', -1, 1, 0.001, 0)] },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_hue, u_p_sat, u_p_bright, u_p_gamma, u_p_r, u_p_g, u_p_b, u_p_offset;
      vec3 rgb2hsv(vec3 c){ vec4 K=vec4(0.0,-1.0/3.0,2.0/3.0,-1.0); vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g)); vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r)); float d=q.x-min(q.w,q.y); float e=1.0e-10; return vec3(abs(q.z+(q.w-q.y)/(6.0*d+e)),d/(q.x+e),q.x); }
      void main(){ vec4 o=T(u_orig,v_uv); vec3 h=rgb2hsv(o.rgb); h.x=fract(h.x+u_p_hue); h.y=clamp(h.y*u_p_sat,0.0,1.0); h.z=h.z*u_p_bright;
        vec3 c=hsv2rgb(vec3(h.x,h.y,1.0))*h.z; c=pow(max(c,0.0),vec3(1.0/u_p_gamma)); c*=vec3(u_p_r,u_p_g,u_p_b); c+=u_p_offset; gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }` }] },
)
// BCC Film Damage shares the S_FilmEffect renderer
{ const fe = EFFECTS.find(e => e.def.type === 'pro_s_filmeffect')!, fd = EFFECTS.find(e => e.def.type === 'pro_bcc_film_damage')!; fd.passes = fe.passes }

// ------------------------------------------------------------- Pro batch 2: remaining BCC / Sapphire looks with AE-style controls
const ROT = `vec2 rot2(vec2 q, float a){ float c=cos(a), s=sin(a); return mat2(c,s,-s,c)*q; }`
const PX = (type: string, name: string, category: string, description: string, params: any[], fs: string, heavy = false): PackEffect =>
  ({ def: { type, name, category, description, params, ...(heavy ? { heavy: true } : {}) } as any, passes: [{ input: 'orig', fs: HEAD + NZ + ROT + fs }] })
const CTR = [P('cx', 'Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Center Y', -0.5, 1.5, 0.001, 0.5)]
const MIXP = P('mix', 'Mix with Original', 0, 1, 0.01, 1)
const OUT = `gl_FragColor = vec4(mix(o.rgb, clamp(c,0.0,1.0), u_p_mix), o.a);`
const BLURLOOP = (uvExpr: string) => `vec4 acc=vec4(0.0); float w=0.0; for(int i=0;i<64;i++){ if(float(i)>=u_p_samples) break; float t=float(i)/max(u_p_samples-1.0,1.0)-0.5; vec2 uv=${uvExpr}; float wi=1.0-abs(t)*u_p_falloff; acc+=T(u_orig,uv)*wi; w+=wi; } vec4 b=acc/max(w,0.0001);`
const SAMP = [P('samples', 'Samples (Quality)', 4, 64, 1, 32), P('falloff', 'Falloff', 0, 1, 0.01, 0)]
EFFECTS.push(
  // ---- glows
  { def: { type: 'pro_s_glowdist', name: 'S_GlowDist', category: 'lighting', heavy: true, description: 'Sapphire S_GlowDist: glow that falls off with distance, multiple scales stacked for a deep, wide bloom.',
      params: [P('thr', 'Threshold', 0, 1, 0.01, 0.3), P('gamma', 'Threshold Gamma', 0.1, 4, 0.01, 1), P('bright', 'Brightness', 0, 8, 0.01, 1), P('width', 'Width', 0, 3, 0.01, 0.5),
        P('falloff', 'Falloff', 0.1, 4, 0.01, 1), P('hue', 'Color Hue', 0, 360, 1, 0), P('sat', 'Color Saturation', 0, 1, 0.01, 0), P('fromSrc', 'Color From Source', 0, 1, 0.01, 1), P('only', 'Glow Only', 0, 1, 1, 0)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: GLOWPASS() },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => (p.width ?? 0.5) * 30 }, { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.width ?? 0.5) * 30 },
      { fs: BLUR, scale: 0.25, dir: [1, 0], radius: p => (p.width ?? 0.5) * 70 }, { fs: BLUR, scale: 0.25, dir: [0, 1], radius: p => (p.width ?? 0.5) * 70 },
      { fs: BLUR, scale: 0.125, dir: [1, 0], radius: p => (p.width ?? 0.5) * 140 }, { fs: BLUR, scale: 0.125, dir: [0, 1], radius: p => (p.width ?? 0.5) * 140 },
      { input: 4, aux: 6, fs: HEAD + `uniform float u_p_bright, u_p_falloff, u_p_hue, u_p_sat, u_p_fromSrc, u_p_only;
        void main(){ vec4 o=T(u_orig,v_uv); vec3 g=(T(u_tex,v_uv).rgb + T(u_aux,v_uv).rgb*pow(0.7,u_p_falloff)*1.4)*u_p_bright; vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0));
          g=mix(vec3(luma(g))*tint,g*mix(vec3(1.0),tint,u_p_sat),u_p_fromSrc); vec3 base=u_p_only>0.5?vec3(0.0):o.rgb;
          gl_FragColor=vec4(clamp(1.0-(1.0-base)*(1.0-clamp(g,0.0,1.0)),0.0,1.0),max(o.a,clamp(luma(g),0.0,1.0))); }` },
    ] },
  { def: { type: 'pro_s_glowedges', name: 'S_GlowEdges', category: 'lighting', heavy: true, description: 'Sapphire S_GlowEdges: glow generated from detected edges.',
      params: [P('edgeThr', 'Edge Threshold', 0, 1, 0.01, 0.1), P('edgeGain', 'Edge Strength', 0, 10, 0.01, 3), P('bright', 'Brightness', 0, 8, 0.01, 1.5), P('width', 'Width', 0, 3, 0.01, 0.4),
        P('hue', 'Color Hue', 0, 360, 1, 190), P('sat', 'Color Saturation', 0, 1, 0.01, 0.7), P('fromSrc', 'Color From Source', 0, 1, 0.01, 0.3), P('only', 'Glow Only', 0, 1, 1, 0)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `uniform float u_p_edgeThr, u_p_edgeGain; void main(){ vec2 px=1.0/u_res; vec3 c=T(u_orig,v_uv).rgb;
        float gx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb)-luma(T(u_orig,v_uv-vec2(px.x,0.0)).rgb), gy=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb)-luma(T(u_orig,v_uv-vec2(0.0,px.y)).rgb);
        float e=clamp((length(vec2(gx,gy))-u_p_edgeThr*0.3)*u_p_edgeGain,0.0,1.0); gl_FragColor=vec4(c*e+e*0.2,e); }` },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => (p.width ?? 0.4) * 30 }, { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.width ?? 0.4) * 30 },
      { input: 'orig', aux: 2, fs: HEAD + `uniform float u_p_bright, u_p_hue, u_p_sat, u_p_fromSrc, u_p_only;
        void main(){ vec4 o=T(u_orig,v_uv); vec4 a=T(u_aux,v_uv); vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); vec3 g=mix(vec3(a.a)*tint,a.rgb,u_p_fromSrc)*u_p_bright*2.0;
          vec3 base=u_p_only>0.5?vec3(0.0):o.rgb; gl_FragColor=vec4(clamp(base+g,0.0,1.0),max(o.a,clamp(a.a*u_p_bright,0.0,1.0))); }` },
    ] },
  PX('pro_s_glowrings', 'S_GlowRings', 'lighting', 'Sapphire S_GlowRings: concentric glowing rings radiating from bright areas.',
    [P('thr', 'Threshold', 0, 1, 0.01, 0.6), P('bright', 'Brightness', 0, 6, 0.01, 1), P('rings', 'Ring Count', 1, 12, 1, 4), P('spacing', 'Ring Spacing (px)', 1, 80, 0.5, 12),
      P('width', 'Ring Width', 0.05, 1, 0.01, 0.35), P('hue', 'Color Hue', 0, 360, 1, 30), P('sat', 'Color Saturation', 0, 1, 0.01, 0.5), MIXP],
    `uniform float u_p_thr, u_p_bright, u_p_rings, u_p_spacing, u_p_width, u_p_hue, u_p_sat, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; vec3 g=vec3(0.0);
      for(int r=1;r<=12;r++){ if(float(r)>u_p_rings) break; float rad=float(r)*u_p_spacing; float acc=0.0;
        for(int k=0;k<12;k++){ float a=float(k)*0.5236; acc+=smoothstep(u_p_thr,1.0,luma(T(u_orig,v_uv+vec2(cos(a),sin(a))*rad*px).rgb)); }
        g+=vec3(acc/12.0)*(1.0-float(r)/(u_p_rings+1.0))*u_p_width*2.0; }
      g*=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0))*u_p_bright; vec3 c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0)); ${OUT} }`),
  PX('pro_s_glint', 'S_Glint', 'lighting', 'Sapphire S_Glint: star-shaped glints on highlights with ray count, length, angle and colour.',
    [P('thr', 'Threshold', 0, 1, 0.01, 0.75), P('bright', 'Brightness', 0, 6, 0.01, 1.2), P('rays', 'Number of Rays', 2, 8, 1, 4), P('length', 'Ray Length (px)', 2, 300, 1, 80),
      P('angle', 'Rotate', -180, 180, 0.5, 45), P('hue', 'Color Hue', 0, 360, 1, 200), P('sat', 'Color Saturation', 0, 1, 0.01, 0.2), P('fromSrc', 'Color From Source', 0, 1, 0.01, 0.6), MIXP],
    `uniform float u_p_thr, u_p_bright, u_p_rays, u_p_length, u_p_angle, u_p_hue, u_p_sat, u_p_fromSrc, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; vec3 g=vec3(0.0);
      for(int r=0;r<8;r++){ if(float(r)>=u_p_rays) break; float a=u_p_angle*0.0174533+float(r)*3.14159/u_p_rays; vec2 d=vec2(cos(a),sin(a));
        for(int i=1;i<=20;i++){ float t=float(i)/20.0; float w=pow(1.0-t,2.0); vec3 s1=T(u_orig,v_uv+d*t*u_p_length*px).rgb, s2=T(u_orig,v_uv-d*t*u_p_length*px).rgb;
          g+=(s1*smoothstep(u_p_thr,1.0,luma(s1))+s2*smoothstep(u_p_thr,1.0,luma(s2)))*w; } }
      g/=10.0; vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); g=mix(vec3(luma(g))*tint,g,u_p_fromSrc)*u_p_bright;
      vec3 c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0)); ${OUT} }`),
  { def: { type: 'pro_bcc_light_wrap', name: 'BCC Light Wrap', category: 'lighting', heavy: true, description: 'BCC Light Wrap: wraps background-coloured light around the edges of the layer.',
      params: [P('width', 'Wrap Width', 0, 100, 0.5, 20), P('intensity', 'Wrap Intensity', 0, 4, 0.01, 1), P('hue', 'Wrap Color Hue', 0, 360, 1, 40), P('sat', 'Wrap Saturation', 0, 1, 0.01, 0.4),
        P('bright', 'Wrap Color Brightness', 0, 2, 0.01, 1), P('fromSrc', 'Use Layer Color', 0, 1, 0.01, 0.5)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `void main(){ gl_FragColor=vec4(T(u_orig,v_uv).a); }` },
      { fs: BLUR, scale: 0.5, dir: [1, 0], radius: p => (p.width ?? 20) * 0.5 }, { fs: BLUR, scale: 0.5, dir: [0, 1], radius: p => (p.width ?? 20) * 0.5 },
      { input: 'orig', aux: 2, fs: HEAD + `uniform float u_p_intensity, u_p_hue, u_p_sat, u_p_bright, u_p_fromSrc;
        void main(){ vec4 o=T(u_orig,v_uv); float bl=T(u_aux,v_uv).a; float rim=clamp((1.0-bl)*o.a*2.0,0.0,1.0)*u_p_intensity;
          vec3 col=mix(hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,u_p_bright)),o.rgb*1.4,u_p_fromSrc); gl_FragColor=vec4(clamp(o.rgb+col*rim,0.0,1.0),o.a); }` },
    ] },
  // ---- distort / warp
  PX('pro_s_distort', 'S_Distort', 'distortion', 'Sapphire S_Distort: fractal noise displacement with amount, frequency, octaves, speed, edge mode and seed.',
    [P('amount', 'Amount (px)', 0, 300, 0.1, 20), P('freq', 'Frequency', 0.1, 40, 0.01, 4), P('freqRelX', 'Freq Rel X', 0.1, 4, 0.01, 1), P('freqRelY', 'Freq Rel Y', 0.1, 4, 0.01, 1),
      P('octaves', 'Octaves', 1, 6, 1, 3), P('speed', 'Speed', 0, 10, 0.01, 1), P('seed', 'Seed', 0, 1000, 1, 0), P('edge', 'Edge Mode (0 Black · 1 Wrap · 2 Reflect)', 0, 2, 1, 2), MIXP],
    `uniform float u_p_amount, u_p_freq, u_p_freqRelX, u_p_freqRelY, u_p_octaves, u_p_speed, u_p_seed, u_p_edge, u_p_mix;
    float fbm(vec2 p){ float v=0.0, a=0.5; for(int i=0;i<6;i++){ if(float(i)>=u_p_octaves) break; v+=a*(vn(p)*2.0-1.0); p*=2.03; a*=0.5; } return v; }
    void main(){ vec4 o=T(u_orig,v_uv); vec2 q=v_uv*u_p_freq*vec2(u_p_freqRelX*u_res.x/u_res.y,u_p_freqRelY); float t=u_time*u_p_speed+u_p_seed;
      vec2 d=vec2(fbm(q+vec2(t,0.0)),fbm(q+vec2(17.3,-t)))*u_p_amount/u_res; vec3 c=edgeSample(u_orig,v_uv+d,u_p_edge).rgb; ${OUT} }`),
  PX('pro_s_warpbubble', 'S_WarpBubble', 'distortion', 'Sapphire S_WarpBubble: animated liquid bubble warp.',
    [P('amount', 'Amount (px)', 0, 200, 0.1, 25), P('freq', 'Bubble Frequency', 0.5, 30, 0.01, 5), P('speed', 'Speed', 0, 10, 0.01, 1), P('sharp', 'Bubble Sharpness', 0.1, 4, 0.01, 1), P('seed', 'Seed', 0, 1000, 1, 0), MIXP],
    `uniform float u_p_amount, u_p_freq, u_p_speed, u_p_sharp, u_p_seed, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 q=v_uv*u_p_freq*vec2(u_res.x/u_res.y,1.0); float t=u_time*u_p_speed+u_p_seed; vec2 cell=floor(q), f=fract(q); vec2 d=vec2(0.0);
      for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 g=vec2(float(x),float(y)); vec2 pt=0.5+0.4*sin(t+6.28*vec2(h21(cell+g),h21(cell+g+3.1))); vec2 r=g+pt-f; float k=exp(-dot(r,r)*4.0*u_p_sharp); d-=r*k; }
      vec3 c=T(u_orig,v_uv+d*u_p_amount/u_res).rgb; ${OUT} }`),
  PX('pro_s_warpfisheye', 'S_WarpFishEye', 'distortion', 'Sapphire S_WarpFishEye: fisheye / pinch lens warp with radius and center.',
    [P('amount', 'Amount', -1, 1, 0.001, 0.5), P('radius', 'Radius', 0.05, 2, 0.01, 0.6), ...CTR, P('aspect', 'Aspect', 0.25, 4, 0.01, 1), P('edge', 'Edge Mode (0 Black · 1 Wrap · 2 Reflect)', 0, 2, 1, 0), MIXP],
    `uniform float u_p_amount, u_p_radius, u_p_cx, u_p_cy, u_p_aspect, u_p_edge, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 c0=vec2(u_p_cx,u_p_cy); vec2 q=(v_uv-c0)*vec2(asp*u_p_aspect,1.0); float r=length(q)/u_p_radius;
      if(r<1.0 && r>0.0){ float nr=mix(pow(r,1.0+u_p_amount),r,smoothstep(0.85,1.0,r)); q*=nr/r; }
      vec3 c=edgeSample(u_orig,c0+q/vec2(asp*u_p_aspect,1.0),u_p_edge).rgb; ${OUT} }`),
  PX('pro_s_warptwist', 'S_WarpTwist', 'distortion', 'Sapphire S_WarpTwist: twist / swirl with angle, radius, center and falloff.',
    [P('angle', 'Twist Angle', -1440, 1440, 0.5, 180), P('radius', 'Radius', 0.05, 2, 0.01, 0.5), ...CTR, P('falloff', 'Falloff', 0.1, 4, 0.01, 1.5), MIXP],
    `uniform float u_p_angle, u_p_radius, u_p_cx, u_p_cy, u_p_falloff, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 c0=vec2(u_p_cx,u_p_cy); vec2 q=(v_uv-c0)*vec2(asp,1.0); float r=length(q)/u_p_radius;
      float a=u_p_angle*0.0174533*pow(clamp(1.0-r,0.0,1.0),u_p_falloff); q=rot2(q,a); vec3 c=T(u_orig,c0+q/vec2(asp,1.0)).rgb; ${OUT} }`),
  PX('pro_s_ripple', 'S_Ripple', 'distortion', 'Sapphire S_Ripple: concentric water ripples with amplitude, wavelength, speed, decay and center.',
    [P('amp', 'Amplitude (px)', 0, 120, 0.1, 10), P('wavelength', 'Wavelength', 0.005, 0.5, 0.001, 0.06), P('speed', 'Speed', -10, 10, 0.01, 1), P('decay', 'Decay', 0, 10, 0.01, 1.5),
      P('phase', 'Phase', 0, 360, 0.5, 0), ...CTR, P('shade', 'Light Shading', 0, 2, 0.01, 0.3), MIXP],
    `uniform float u_p_amp, u_p_wavelength, u_p_speed, u_p_decay, u_p_phase, u_p_cx, u_p_cy, u_p_shade, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(asp,1.0); float r=length(q);
      float w=sin(r/u_p_wavelength*6.2832-u_time*u_p_speed*6.2832+u_p_phase*0.0174533)*exp(-r*u_p_decay); vec2 dir=r>0.0?q/r:vec2(0.0);
      vec3 c=T(u_orig,v_uv+dir/vec2(asp,1.0)*w*u_p_amp/u_res.y).rgb*(1.0+w*u_p_shade*0.5); ${OUT} }`),
  PX('pro_kaleido', 'S_Kaleido', 'distortion', 'Kaleidoscope (Sapphire S_Kaleido / BCC Kaleido): segments, rotation, zoom, center and offset with mirror edges.',
    [P('segments', 'Segments', 2, 32, 1, 6), P('rotate', 'Rotate', -360, 360, 0.5, 0), P('zoom', 'Zoom', 0.1, 6, 0.01, 1), ...CTR, P('ox', 'Source Offset X', -1, 1, 0.001, 0), P('oy', 'Source Offset Y', -1, 1, 0.001, 0), MIXP],
    `uniform float u_p_segments, u_p_rotate, u_p_zoom, u_p_cx, u_p_cy, u_p_ox, u_p_oy, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(asp,1.0); q=rot2(q,u_p_rotate*0.0174533);
      float seg=6.2832/u_p_segments; float a=atan(q.y,q.x); a=mod(a,seg); a=min(a,seg-a); vec2 s=vec2(cos(a),sin(a))*length(q)/u_p_zoom;
      vec2 uv=vec2(0.5)+vec2(u_p_ox,u_p_oy)+s/vec2(asp,1.0); uv=1.0-abs(mod(uv,2.0)-1.0); vec3 c=T(u_orig,uv).rgb; ${OUT} }`),
  PX('pro_bcc_lens_distort', 'BCC Lens Distort', 'distortion', 'BCC Lens Distort: barrel / pincushion with cubic term, chromatic fringe, scale and center.',
    [P('distort', 'Distortion', -2, 2, 0.001, 0.3), P('cubic', 'Cubic Distortion', -2, 2, 0.001, 0), P('scale', 'Scale', 0.25, 3, 0.001, 1), P('fringe', 'Chromatic Fringe', 0, 0.2, 0.001, 0.01), ...CTR, P('edge', 'Edge Mode (0 Black · 1 Wrap · 2 Reflect)', 0, 2, 1, 0), MIXP],
    `uniform float u_p_distort, u_p_cubic, u_p_scale, u_p_fringe, u_p_cx, u_p_cy, u_p_edge, u_p_mix;
    vec2 L(vec2 uv, float k){ float asp=u_res.x/u_res.y; vec2 c0=vec2(u_p_cx,u_p_cy); vec2 q=(uv-c0)*vec2(asp,1.0); float r2=dot(q,q); q*=(1.0+(u_p_distort+k)*r2+u_p_cubic*r2*r2)/u_p_scale; return c0+q/vec2(asp,1.0); }
    void main(){ vec4 o=T(u_orig,v_uv); vec3 c=vec3(edgeSample(u_orig,L(v_uv,u_p_fringe),u_p_edge).r,edgeSample(u_orig,L(v_uv,0.0),u_p_edge).g,edgeSample(u_orig,L(v_uv,-u_p_fringe),u_p_edge).b); ${OUT} }`),
  PX('pro_bcc_shockwave', 'BCC Shockwave', 'distortion', 'BCC Shockwave: expanding refractive ring with radius, width, strength, speed and chromatic edge.',
    [P('radius', 'Ring Radius', 0, 1.5, 0.001, 0.3), P('speed', 'Expand Speed', 0, 4, 0.01, 0), P('width', 'Ring Width', 0.005, 0.5, 0.001, 0.08), P('strength', 'Refraction (px)', -200, 200, 0.5, 40),
      P('chroma', 'Chromatic Edge', 0, 1, 0.01, 0.3), P('bright', 'Ring Brightness', 0, 2, 0.01, 0.2), ...CTR, MIXP],
    `uniform float u_p_radius, u_p_speed, u_p_width, u_p_strength, u_p_chroma, u_p_bright, u_p_cx, u_p_cy, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(asp,1.0); float r=length(q); float R=u_p_radius+u_time*u_p_speed;
      float x=(r-R)/u_p_width; float prof=x*exp(-x*x*3.0); vec2 dir=r>0.0?q/r/vec2(asp,1.0):vec2(0.0); vec2 d=dir*prof*u_p_strength/u_res.y;
      vec3 c=vec3(T(u_orig,v_uv-d*(1.0+u_p_chroma)).r,T(u_orig,v_uv-d).g,T(u_orig,v_uv-d*(1.0-u_p_chroma)).b)+exp(-x*x*3.0)*u_p_bright; ${OUT} }`),
  PX('pro_bcc_mirror', 'BCC Mirror', 'perspective', 'BCC Mirror: mirror around a line with angle, center, side and blend.',
    [P('angle', 'Mirror Angle', -180, 180, 0.5, 90), ...CTR, P('side', 'Reflect Side (0 A · 1 B)', 0, 1, 1, 0), P('soft', 'Seam Softness', 0, 0.2, 0.001, 0), MIXP],
    `uniform float u_p_angle, u_p_cx, u_p_cy, u_p_side, u_p_soft, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; float a=u_p_angle*0.0174533; vec2 n=vec2(cos(a),sin(a)); vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(asp,1.0); float d=dot(q,n);
      if(u_p_side>0.5) d=-d; vec2 m=q; if(d<0.0) m=q-2.0*dot(q,n)*n; vec3 r=T(u_orig,vec2(u_p_cx,u_p_cy)+m/vec2(asp,1.0)).rgb;
      vec3 c=mix(r,o.rgb,smoothstep(-u_p_soft-0.0001,u_p_soft,d)); ${OUT} }`),
  // ---- blurs
  PX('pro_dir_blur', 'BCC Directional Blur', 'stylize', 'Directional / motion blur (BCC Directional Blur, Sapphire S_BlurMotion / S_BlurDirectional): length, angle, quality, falloff and bias.',
    [P('length', 'Blur Length (px)', 0, 400, 0.1, 30), P('angle', 'Angle', -360, 360, 0.5, 0), P('bias', 'Direction Bias', -1, 1, 0.01, 0), ...SAMP, MIXP],
    `uniform float u_p_length, u_p_angle, u_p_bias, u_p_samples, u_p_falloff, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float a=u_p_angle*0.0174533; vec2 d=vec2(cos(a),sin(a))*u_p_length/u_res; ${BLURLOOP('v_uv+d*(t+u_p_bias*0.5)')} vec3 c=b.rgb; gl_FragColor=vec4(mix(o.rgb,c,u_p_mix),mix(o.a,b.a,u_p_mix)); }`, true),
  PX('pro_zoom_blur', 'S_ZoomBlur', 'stylize', 'Zoom / radial-zoom blur (Sapphire S_ZoomBlur, BCC Radial Blur zoom): amount, center, quality, falloff and bias.',
    [P('amount', 'Zoom Amount', 0, 1, 0.001, 0.15), ...CTR, P('bias', 'In / Out Bias', -1, 1, 0.01, 0), ...SAMP, MIXP],
    `uniform float u_p_amount, u_p_cx, u_p_cy, u_p_bias, u_p_samples, u_p_falloff, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 c0=vec2(u_p_cx,u_p_cy); ${BLURLOOP('c0+(v_uv-c0)*(1.0-(t+u_p_bias*0.5)*u_p_amount)')} vec3 c=b.rgb; gl_FragColor=vec4(mix(o.rgb,c,u_p_mix),mix(o.a,b.a,u_p_mix)); }`, true),
  PX('pro_spin_blur', 'BCC Radial Blur', 'stylize', 'BCC Radial Blur: spin and zoom blur around a center with quality and falloff.',
    [P('spin', 'Spin Angle', 0, 90, 0.1, 6), P('zoom', 'Zoom Amount', 0, 1, 0.001, 0), ...CTR, ...SAMP, MIXP],
    `uniform float u_p_spin, u_p_zoom, u_p_cx, u_p_cy, u_p_samples, u_p_falloff, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 c0=vec2(u_p_cx,u_p_cy);
      ${BLURLOOP('c0+rot2((v_uv-c0)*vec2(asp,1.0)*(1.0-t*u_p_zoom),t*u_p_spin*0.0174533)/vec2(asp,1.0)')} vec3 c=b.rgb; gl_FragColor=vec4(mix(o.rgb,c,u_p_mix),mix(o.a,b.a,u_p_mix)); }`, true),
  { def: { type: 'pro_gauss_blur', name: 'BCC Gaussian Blur', category: 'stylize', heavy: true, description: 'BCC Gaussian Blur: blur amount with separate horizontal / vertical, repeat edge and alpha handling.',
      params: [P('amount', 'Blur Amount', 0, 200, 0.1, 10), P('h', 'Horizontal', 0, 4, 0.01, 1), P('v', 'Vertical', 0, 4, 0.01, 1), MIXP] },
    passes: [
      { input: 'orig', fs: BLUR, dir: [1, 0], radius: p => (p.amount ?? 10) * (p.h ?? 1) }, { fs: BLUR, dir: [0, 1], radius: p => (p.amount ?? 10) * (p.v ?? 1) },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_mix; void main(){ vec4 o=T(u_orig,v_uv), b=T(u_aux,v_uv); gl_FragColor=mix(o,b,u_p_mix); }` },
    ] },
  { def: { type: 'pro_tilt_shift', name: 'BCC Tilt Shift', category: 'stylize', heavy: true, description: 'BCC Tilt Shift: miniature focus band with center, angle, width, falloff, blur amount and saturation boost.',
      params: [P('amount', 'Blur Amount', 0, 80, 0.1, 15), P('cy', 'Focus Center', 0, 1, 0.001, 0.5), P('angle', 'Focus Angle', -90, 90, 0.5, 0), P('width', 'Focus Width', 0, 1, 0.001, 0.15),
        P('falloff', 'Falloff', 0.001, 1, 0.001, 0.25), P('sat', 'Saturation Boost', 0, 2, 0.01, 1.2), P('showBand', 'Show Focus Band', 0, 1, 1, 0)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: BLUR, dir: [1, 0], radius: p => (p.amount ?? 15) * 0.5 }, { scale: 0.5, fs: BLUR, dir: [0, 1], radius: p => (p.amount ?? 15) * 0.5 },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_cy, u_p_angle, u_p_width, u_p_falloff, u_p_sat, u_p_showBand;
        void main(){ vec4 o=T(u_orig,v_uv), b=T(u_aux,v_uv); float a=u_p_angle*0.0174533; float d=abs(dot(v_uv-vec2(0.5,u_p_cy),vec2(-sin(a),cos(a))));
          float m=smoothstep(u_p_width*0.5,u_p_width*0.5+u_p_falloff,d); vec4 c=mix(o,b,m); float l=luma(c.rgb); c.rgb=clamp(mix(vec3(l),c.rgb,u_p_sat),0.0,1.0);
          if(u_p_showBand>0.5) c.rgb=mix(c.rgb,vec3(1.0,0.2,0.4),(1.0-m)*0.4); gl_FragColor=c; }` },
    ] },
  // ---- stylize / film
  PX('pro_tv_damage', 'S_TVDamage', 'stylize', 'TV damage (Sapphire S_TVDamage, BCC Damaged TV): roll, scan lines, noise, ghosting, colour bleed, wobble and static bars.',
    [P('roll', 'Vertical Roll', 0, 2, 0.01, 0), P('scan', 'Scan Lines', 0, 1, 0.01, 0.35), P('scanFreq', 'Scan Line Freq', 50, 1200, 1, 360), P('noise', 'Noise', 0, 1, 0.01, 0.25),
      P('ghost', 'Ghosting', 0, 1, 0.01, 0.25), P('bleed', 'Color Bleed (px)', 0, 30, 0.1, 4), P('wobble', 'Line Wobble', 0, 1, 0.01, 0.25), P('bars', 'Static Bars', 0, 1, 0.01, 0.3),
      P('sat', 'Saturation', 0, 2, 0.01, 0.85), P('rate', 'Rate', 1, 60, 1, 24), P('seed', 'Seed', 0, 1000, 1, 0), MIXP],
    `uniform float u_p_roll, u_p_scan, u_p_scanFreq, u_p_noise, u_p_ghost, u_p_bleed, u_p_wobble, u_p_bars, u_p_sat, u_p_rate, u_p_seed, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float fr=floor(u_time*u_p_rate)+u_p_seed*5.0; vec2 uv=v_uv; uv.y=fract(uv.y+u_time*u_p_roll);
      uv.x+=sin(uv.y*40.0+u_time*13.0)*0.004*u_p_wobble+(sn(uv.y*30.0+fr,u_p_seed)*0.01*u_p_wobble);
      float bx=u_p_bleed/u_res.x; vec3 c=vec3(T(u_orig,uv+vec2(bx,0.0)).r,T(u_orig,uv).g,T(u_orig,uv-vec2(bx,0.0)).b);
      c=mix(c,(c+T(u_orig,uv-vec2(0.02,0.0)).rgb)*0.5,u_p_ghost); c=mix(vec3(luma(c)),c,u_p_sat);
      c*=1.0-u_p_scan*0.5*(0.5+0.5*sin(uv.y*u_p_scanFreq*3.1416)); c+=(h21(v_uv*u_res+fr)-0.5)*u_p_noise*0.6;
      float bar=smoothstep(0.0,0.03,abs(fract(v_uv.y*1.5-u_time*0.3)-0.5)-0.4); c+=(1.0-bar)*u_p_bars*0.25*h21(vec2(v_uv.y*200.0,fr)); ${OUT} }`),
  PX('pro_s_flicker', 'S_Flicker', 'stylize', 'Sapphire S_Flicker: brightness / colour flicker with amount, rate, smoothness and seed.',
    [P('amount', 'Flicker Amount', 0, 2, 0.01, 0.3), P('rate', 'Flicker Rate', 0.1, 60, 0.1, 12), P('smooth', 'Smoothness', 0, 1, 0.01, 0.3), P('colorAmt', 'Color Flicker', 0, 1, 0.01, 0), P('seed', 'Seed', 0, 1000, 1, 0), MIXP],
    `uniform float u_p_amount, u_p_rate, u_p_smooth, u_p_colorAmt, u_p_seed, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float t=u_time*u_p_rate; float hard=h21(vec2(floor(t),u_p_seed))*2.0-1.0; float soft=sn(t,u_p_seed); float f=mix(hard,soft,u_p_smooth);
      vec3 cf=vec3(sn(t,u_p_seed+1.0),sn(t,u_p_seed+2.0),sn(t,u_p_seed+3.0))*u_p_colorAmt*0.3; vec3 c=o.rgb*(1.0+f*u_p_amount*0.5+cf); ${OUT} }`),
  PX('pro_mosaic', 'S_Mosaic', 'stylize', 'Mosaic (Sapphire S_Mosaic, BCC Mosaic): cell size, aspect, rotation, offset, edge gap and sharp / smooth colour.',
    [P('size', 'Cell Size (px)', 1, 300, 0.5, 20), P('aspect', 'Cell Aspect', 0.2, 5, 0.01, 1), P('rotate', 'Rotate', -180, 180, 0.5, 0), P('ox', 'Offset X', 0, 1, 0.001, 0), P('oy', 'Offset Y', 0, 1, 0.001, 0),
      P('gap', 'Edge Gap', 0, 0.5, 0.005, 0), P('gapBright', 'Gap Brightness', 0, 1, 0.01, 0), MIXP],
    `uniform float u_p_size, u_p_aspect, u_p_rotate, u_p_ox, u_p_oy, u_p_gap, u_p_gapBright, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 p=rot2(v_uv*u_res,u_p_rotate*0.0174533); vec2 cs=vec2(u_p_size*u_p_aspect,u_p_size); vec2 cell=floor(p/cs+vec2(u_p_ox,u_p_oy)); vec2 f=fract(p/cs+vec2(u_p_ox,u_p_oy));
      vec2 cp=rot2((cell+0.5-vec2(u_p_ox,u_p_oy))*cs,-u_p_rotate*0.0174533)/u_res; vec3 c=T(u_orig,cp).rgb; float e=step(u_p_gap*0.5,min(min(f.x,1.0-f.x),min(f.y,1.0-f.y))); c=mix(vec3(u_p_gapBright),c,u_p_gap>0.0?e:1.0); ${OUT} }`),
  PX('pro_halftone', 'S_Halftone', 'stylize', 'Halftone (Sapphire S_Halftone, BCC Halftone): dot size, angle, shape, softness, colour/mono, ink and paper colour.',
    [P('size', 'Dot Spacing (px)', 2, 80, 0.1, 8), P('angle', 'Screen Angle', -90, 90, 0.5, 45), P('shape', 'Shape (0 Dot · 1 Line · 2 Square)', 0, 2, 1, 0), P('soft', 'Softness', 0, 1, 0.01, 0.15),
      P('color', 'Color (0 Mono · 1 CMY)', 0, 1, 1, 0), P('contrast', 'Contrast', 0.2, 4, 0.01, 1), P('paper', 'Paper Brightness', 0, 1, 0.01, 1), P('ink', 'Ink Brightness', 0, 1, 0.01, 0), MIXP],
    `uniform float u_p_size, u_p_angle, u_p_shape, u_p_soft, u_p_color, u_p_contrast, u_p_paper, u_p_ink, u_p_mix;
    float dotm(float v, float ang){ vec2 p=rot2(v_uv*u_res,ang)/u_p_size; vec2 f=fract(p)-0.5; float d= u_p_shape<0.5?length(f)*1.414: u_p_shape<1.5?abs(f.y)*2.0:max(abs(f.x),abs(f.y))*2.0;
      float s=sqrt(clamp(v,0.0,1.0)); return smoothstep(s+u_p_soft*0.5+0.01,s-u_p_soft*0.5,d); }
    void main(){ vec4 o=T(u_orig,v_uv); float a=u_p_angle*0.0174533; vec3 s=clamp((o.rgb-0.5)*u_p_contrast+0.5,0.0,1.0); vec3 c;
      if(u_p_color<0.5){ float m=dotm(1.0-luma(s),a); c=mix(vec3(u_p_paper),vec3(u_p_ink),m); }
      else { vec3 cmy=1.0-s; c=vec3(u_p_paper)*vec3(1.0-dotm(cmy.r,a+0.26),1.0-dotm(cmy.g,a+1.31),1.0-dotm(cmy.b,a)); } ${OUT} }`),
  PX('pro_s_edgecolorize', 'S_EdgeColorize', 'stylize', 'Sapphire S_EdgeColorize: colour-coded edges by direction with width, threshold and background.',
    [P('thr', 'Edge Threshold', 0, 1, 0.01, 0.05), P('gain', 'Edge Gain', 0, 20, 0.01, 4), P('width', 'Edge Width (px)', 0.5, 6, 0.01, 1), P('hueShift', 'Hue Shift', 0, 360, 1, 0),
      P('sat', 'Saturation', 0, 1, 0.01, 1), P('bg', 'Background (0 Black · 1 Source)', 0, 1, 0.01, 0), MIXP],
    `uniform float u_p_thr, u_p_gain, u_p_width, u_p_hueShift, u_p_sat, u_p_bg, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 px=u_p_width/u_res; float gx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb)-luma(T(u_orig,v_uv-vec2(px.x,0.0)).rgb), gy=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb)-luma(T(u_orig,v_uv-vec2(0.0,px.y)).rgb);
      float e=clamp((length(vec2(gx,gy))-u_p_thr*0.2)*u_p_gain,0.0,1.0); vec3 ec=hsv2rgb(vec3(fract(atan(gy,gx)/6.2832+u_p_hueShift/360.0),u_p_sat,1.0)); vec3 c=mix(o.rgb*u_p_bg,ec,e); ${OUT} }`),
  PX('pro_cartoon', 'S_Cartoon', 'stylize', 'Cartoon look (Sapphire S_Cartoon, BCC Cartoon Look): colour levels, smoothing, ink lines width/threshold, saturation.',
    [P('levels', 'Color Levels', 2, 16, 1, 6), P('smooth', 'Smoothing (px)', 0, 6, 0.01, 2), P('lineThr', 'Line Threshold', 0, 1, 0.01, 0.15), P('lineWidth', 'Line Width (px)', 0.5, 5, 0.01, 1.2),
      P('lineDark', 'Line Darkness', 0, 1, 0.01, 1), P('sat', 'Saturation', 0, 2, 0.01, 1.2), P('bright', 'Brightness', 0, 2, 0.01, 1), MIXP],
    `uniform float u_p_levels, u_p_smooth, u_p_lineThr, u_p_lineWidth, u_p_lineDark, u_p_sat, u_p_bright, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; vec3 s=vec3(0.0); for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++) s+=T(u_orig,v_uv+vec2(float(x),float(y))*px*u_p_smooth*0.5).rgb; s/=25.0;
      vec3 q=floor(s*u_p_levels+0.5)/u_p_levels; q=mix(vec3(luma(q)),q,u_p_sat)*u_p_bright; vec2 w=px*u_p_lineWidth;
      float gx=luma(T(u_orig,v_uv+vec2(w.x,0.0)).rgb)-luma(T(u_orig,v_uv-vec2(w.x,0.0)).rgb), gy=luma(T(u_orig,v_uv+vec2(0.0,w.y)).rgb)-luma(T(u_orig,v_uv-vec2(0.0,w.y)).rgb);
      float e=smoothstep(u_p_lineThr*0.5,u_p_lineThr*0.5+0.08,length(vec2(gx,gy))); vec3 c=q*(1.0-e*u_p_lineDark); ${OUT} }`),
  PX('pro_pencil', 'BCC Pencil Sketch', 'stylize', 'BCC Pencil Sketch: dodge-based pencil with stroke length, angle, darkness, paper colour and colour amount.',
    [P('stroke', 'Stroke Length (px)', 1, 20, 0.1, 6), P('angle', 'Stroke Angle', -90, 90, 0.5, 45), P('dark', 'Pencil Darkness', 0, 4, 0.01, 1.5), P('detail', 'Detail', 0, 1, 0.01, 0.5),
      P('paper', 'Paper Brightness', 0, 1, 0.01, 0.96), P('color', 'Color Amount', 0, 1, 0.01, 0), MIXP],
    `uniform float u_p_stroke, u_p_angle, u_p_dark, u_p_detail, u_p_paper, u_p_color, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; float a=u_p_angle*0.0174533; vec2 d=vec2(cos(a),sin(a))*px; float l=luma(o.rgb); float b=0.0;
      for(int i=-6;i<=6;i++) b+=luma(T(u_orig,v_uv+d*float(i)*u_p_stroke/6.0).rgb); b/=13.0; float e=clamp(1.0-(b-l)*(8.0+u_p_detail*20.0)*u_p_dark*0.3,0.0,1.0);
      e*=0.92+0.08*h21(floor(rot2(v_uv*u_res,a)*vec2(0.3,3.0))); vec3 c=mix(vec3(u_p_paper*e),o.rgb*e*1.1,u_p_color); ${OUT} }`),
  PX('pro_ink', 'BCC Ink Sketch', 'stylize', 'BCC Ink Sketch: bold ink outlines with fill, threshold, width, ink and paper colour.',
    [P('thr', 'Ink Threshold', 0, 1, 0.01, 0.12), P('width', 'Line Width (px)', 0.5, 6, 0.01, 1.5), P('fill', 'Fill Amount', 0, 1, 0.01, 0.3), P('fillThr', 'Fill Threshold', 0, 1, 0.01, 0.35),
      P('inkHue', 'Ink Hue', 0, 360, 1, 0), P('inkSat', 'Ink Saturation', 0, 1, 0.01, 0), P('paper', 'Paper Brightness', 0, 1, 0.01, 0.97), MIXP],
    `uniform float u_p_thr, u_p_width, u_p_fill, u_p_fillThr, u_p_inkHue, u_p_inkSat, u_p_paper, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 w=u_p_width/u_res; float gx=luma(T(u_orig,v_uv+vec2(w.x,0.0)).rgb)-luma(T(u_orig,v_uv-vec2(w.x,0.0)).rgb), gy=luma(T(u_orig,v_uv+vec2(0.0,w.y)).rgb)-luma(T(u_orig,v_uv-vec2(0.0,w.y)).rgb);
      float e=smoothstep(u_p_thr*0.4,u_p_thr*0.4+0.05,length(vec2(gx,gy))); float f=(1.0-step(u_p_fillThr,luma(o.rgb)))*u_p_fill; vec3 ink=hsv2rgb(vec3(u_p_inkHue/360.0,u_p_inkSat,0.08));
      vec3 c=mix(vec3(u_p_paper),ink,clamp(e+f,0.0,1.0)); ${OUT} }`),
  PX('pro_posterize', 'BCC Posterize', 'color', 'BCC Posterize: per-channel levels, gamma, smoothness and dither.',
    [P('levels', 'Levels', 2, 64, 1, 6), P('r', 'Red Levels Scale', 0.25, 4, 0.01, 1), P('g', 'Green Levels Scale', 0.25, 4, 0.01, 1), P('b', 'Blue Levels Scale', 0.25, 4, 0.01, 1),
      P('gamma', 'Gamma', 0.2, 4, 0.01, 1), P('smooth', 'Smoothness', 0, 1, 0.01, 0), P('dither', 'Dither', 0, 1, 0.01, 0), MIXP],
    `uniform float u_p_levels, u_p_r, u_p_g, u_p_b, u_p_gamma, u_p_smooth, u_p_dither, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec3 L=max(vec3(2.0),u_p_levels*vec3(u_p_r,u_p_g,u_p_b)); vec3 x=pow(max(o.rgb,0.0),vec3(u_p_gamma))*(L-1.0)+(h21(v_uv*u_res)-0.5)*u_p_dither;
      vec3 f=fract(x); vec3 q=(floor(x)+smoothstep(0.5-u_p_smooth*0.5,0.5+u_p_smooth*0.5+0.0001,f))/(L-1.0); vec3 c=pow(q,vec3(1.0/u_p_gamma)); ${OUT} }`),
  // ---- colour
  PX('pro_duotone', 'S_Duotone', 'color', 'Duotone / gradient map (Sapphire S_Duotone, BCC Gradient Map): shadow, mid and highlight colours with balance and contrast.',
    [P('h1', 'Shadow Hue', 0, 360, 1, 250), P('s1', 'Shadow Saturation', 0, 1, 0.01, 0.8), P('v1', 'Shadow Brightness', 0, 1, 0.01, 0.15),
      P('h2', 'Mid Hue', 0, 360, 1, 320), P('s2', 'Mid Saturation', 0, 1, 0.01, 0.7), P('useMid', 'Use Midtone', 0, 1, 1, 0),
      P('h3', 'Highlight Hue', 0, 360, 1, 40), P('s3', 'Highlight Saturation', 0, 1, 0.01, 0.5), P('v3', 'Highlight Brightness', 0, 1, 0.01, 1),
      P('balance', 'Balance', -1, 1, 0.01, 0), P('contrast', 'Contrast', 0.2, 4, 0.01, 1), MIXP],
    `uniform float u_p_h1, u_p_s1, u_p_v1, u_p_h2, u_p_s2, u_p_useMid, u_p_h3, u_p_s3, u_p_v3, u_p_balance, u_p_contrast, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float l=clamp((luma(o.rgb)-0.5)*u_p_contrast+0.5+u_p_balance*0.5,0.0,1.0); vec3 a=hsv2rgb(vec3(u_p_h1/360.0,u_p_s1,u_p_v1)), m=hsv2rgb(vec3(u_p_h2/360.0,u_p_s2,0.6)), b=hsv2rgb(vec3(u_p_h3/360.0,u_p_s3,u_p_v3));
      vec3 c=u_p_useMid>0.5?(l<0.5?mix(a,m,l*2.0):mix(m,b,l*2.0-1.0)):mix(a,b,l); ${OUT} }`),
  PX('pro_sharpen', 'S_Sharpen', 'color', 'Sharpen / unsharp mask (Sapphire S_Sharpen, BCC Unsharp Mask): amount, radius, threshold and luma-only.',
    [P('amount', 'Amount', 0, 5, 0.01, 1), P('radius', 'Radius (px)', 0.5, 10, 0.01, 1.5), P('thr', 'Threshold', 0, 0.5, 0.001, 0), P('lumaOnly', 'Luma Only', 0, 1, 1, 1), MIXP],
    `uniform float u_p_amount, u_p_radius, u_p_thr, u_p_lumaOnly, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); vec2 px=u_p_radius/u_res; vec3 b=vec3(0.0); for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++) b+=T(u_orig,v_uv+vec2(float(x),float(y))*px).rgb; b/=9.0;
      vec3 d=o.rgb-b; if(u_p_lumaOnly>0.5) d=vec3(luma(d)); d*=step(u_p_thr,abs(luma(d))); vec3 c=o.rgb+d*u_p_amount*2.0; ${OUT} }`),
  PX('pro_color_balance', 'BCC Color Balance', 'color', 'BCC Color Balance: shadows / midtones / highlights lift for R-G-B, preserve luminance.',
    [P('sr', 'Shadows Red', -1, 1, 0.001, 0), P('sg', 'Shadows Green', -1, 1, 0.001, 0), P('sb', 'Shadows Blue', -1, 1, 0.001, 0),
      P('mr', 'Midtones Red', -1, 1, 0.001, 0), P('mg', 'Midtones Green', -1, 1, 0.001, 0), P('mb', 'Midtones Blue', -1, 1, 0.001, 0),
      P('hr', 'Highlights Red', -1, 1, 0.001, 0), P('hg', 'Highlights Green', -1, 1, 0.001, 0), P('hb', 'Highlights Blue', -1, 1, 0.001, 0), P('keepL', 'Preserve Luminance', 0, 1, 1, 1), MIXP],
    `uniform float u_p_sr, u_p_sg, u_p_sb, u_p_mr, u_p_mg, u_p_mb, u_p_hr, u_p_hg, u_p_hb, u_p_keepL, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb); float ws=1.0-smoothstep(0.0,0.5,l), wh=smoothstep(0.5,1.0,l), wm=1.0-ws-wh;
      vec3 c=o.rgb+(vec3(u_p_sr,u_p_sg,u_p_sb)*ws+vec3(u_p_mr,u_p_mg,u_p_mb)*wm+vec3(u_p_hr,u_p_hg,u_p_hb)*wh)*0.5; if(u_p_keepL>0.5) c+=l-luma(c); ${OUT} }`),
  PX('pro_hue_cycle', 'BCC Hue Cycle', 'color', 'BCC Hue Cycle: animated hue rotation with speed, offset, saturation and luma-based spread.',
    [P('speed', 'Cycle Speed (rev/s)', -5, 5, 0.01, 0.25), P('offset', 'Hue Offset', 0, 360, 1, 0), P('spread', 'Luma Spread', 0, 4, 0.01, 0), P('sat', 'Saturation', 0, 2, 0.01, 1), MIXP],
    `uniform float u_p_speed, u_p_offset, u_p_spread, u_p_sat, u_p_mix;
    vec3 rgb2hsv(vec3 c){ vec4 K=vec4(0.0,-1.0/3.0,2.0/3.0,-1.0); vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g)); vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r)); float d=q.x-min(q.w,q.y); return vec3(abs(q.z+(q.w-q.y)/(6.0*d+1e-10)),d/(q.x+1e-10),q.x); }
    void main(){ vec4 o=T(u_orig,v_uv); vec3 h=rgb2hsv(o.rgb); h.x=fract(h.x+u_time*u_p_speed+u_p_offset/360.0+h.z*u_p_spread); h.y=clamp(h.y*u_p_sat,0.0,1.0); vec3 c=hsv2rgb(h); ${OUT} }`),
  PX('pro_rgb_shake', 'BCC RGB Shake', 'stylize', 'BCC RGB Shake: random per-channel offset and frame shake with amount, frequency, seed and blend.',
    [P('amount', 'Shake Amount (px)', 0, 120, 0.1, 12), P('split', 'RGB Separation (px)', 0, 80, 0.1, 10), P('freq', 'Frequency', 0, 60, 0.01, 12), P('rotate', 'Rotate Amount', 0, 20, 0.01, 0), P('seed', 'Seed', 0, 1000, 1, 0), MIXP],
    `uniform float u_p_amount, u_p_split, u_p_freq, u_p_rotate, u_p_seed, u_p_mix;
    vec2 sh(float k){ float t=u_time*u_p_freq; return (vec2(sn(t,u_p_seed+k),sn(t,u_p_seed+k+9.0))*u_p_split+vec2(sn(t,u_p_seed),sn(t,u_p_seed+5.0))*u_p_amount)/u_res; }
    void main(){ vec4 o=T(u_orig,v_uv); float a=sn(u_time*u_p_freq,u_p_seed+20.0)*u_p_rotate*0.0174533; vec2 uv=vec2(0.5)+rot2(v_uv-0.5,a);
      vec3 c=vec3(T(u_orig,uv+sh(1.0)).r,T(u_orig,uv+sh(2.0)).g,T(u_orig,uv+sh(3.0)).b); ${OUT} }`),
)

// ------------------------------------------------------------- Pro batch 3: generators, keys, glitch & beat
EFFECTS.push(
  PX('pro_s_zap', 'S_Zap', 'lighting', 'Sapphire S_Zap: animated lightning bolt between two points with branches, jaggedness, glow and colour.',
    [P('x1', 'From X', -0.5, 1.5, 0.001, 0.2), P('y1', 'From Y', -0.5, 1.5, 0.001, 0.2), P('x2', 'To X', -0.5, 1.5, 0.001, 0.8), P('y2', 'To Y', -0.5, 1.5, 0.001, 0.8),
      P('jag', 'Jaggedness', 0, 1, 0.01, 0.35), P('freq', 'Frequency', 1, 40, 0.1, 10), P('width', 'Core Width (px)', 0.2, 20, 0.1, 2), P('glow', 'Glow Width', 0, 4, 0.01, 1),
      P('bright', 'Brightness', 0, 6, 0.01, 1.5), P('branches', 'Branches', 0, 1, 0.01, 0.4), P('rate', 'Flicker Rate', 0, 60, 0.1, 12), P('hue', 'Color Hue', 0, 360, 1, 210), P('sat', 'Color Saturation', 0, 1, 0.01, 0.6), P('seed', 'Seed', 0, 1000, 1, 0)],
    `uniform float u_p_x1, u_p_y1, u_p_x2, u_p_y2, u_p_jag, u_p_freq, u_p_width, u_p_glow, u_p_bright, u_p_branches, u_p_rate, u_p_hue, u_p_sat, u_p_seed;
    float bolt(vec2 p, vec2 a, vec2 b, float seed, float fr){ vec2 ab=b-a; float L=length(ab); vec2 dir=ab/L, nrm=vec2(-dir.y,dir.x); float t=clamp(dot(p-a,dir)/L,0.0,1.0);
      float off=(sn(t*u_p_freq+fr,seed)+0.5*sn(t*u_p_freq*2.7+fr,seed+3.0))*u_p_jag*L*0.25*sin(t*3.1416); vec2 q=a+dir*t*L+nrm*off; return length((p-q)*u_res)/1.0; }
    void main(){ vec4 o=T(u_orig,v_uv); float fr=floor(u_time*u_p_rate)+u_p_seed; vec2 a=vec2(u_p_x1,u_p_y1), b=vec2(u_p_x2,u_p_y2);
      float d=bolt(v_uv,a,b,u_p_seed,fr); float e=0.0; e+=smoothstep(u_p_width,0.0,d)+exp(-d/(u_p_width*6.0*u_p_glow+0.01))*0.6;
      for(int i=0;i<3;i++){ float fi=float(i); if(h21(vec2(fi,fr))>u_p_branches) continue; float t=0.2+0.6*h21(vec2(fi+4.0,fr)); vec2 s=mix(a,b,t);
        vec2 en=s+(vec2(h21(vec2(fi,fr+1.0)),h21(vec2(fi,fr+2.0)))-0.5)*length(b-a)*0.6; float db=bolt(v_uv,s,en,u_p_seed+fi*11.0,fr); e+=(smoothstep(u_p_width*0.6,0.0,db)+exp(-db/(u_p_width*4.0*u_p_glow+0.01))*0.35)*0.7; }
      e*=0.75+0.25*h21(vec2(fr,9.0)); vec3 col=mix(hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)),vec3(1.0),smoothstep(0.6,1.2,e))*e*u_p_bright;
      gl_FragColor=vec4(clamp(o.rgb+col,0.0,1.0),max(o.a,clamp(e,0.0,1.0))); }`),
  PX('pro_s_aurora', 'S_Aurora', 'generate', 'Sapphire S_Aurora: flowing aurora curtains with colours, height, waviness, speed and brightness.',
    [P('bright', 'Brightness', 0, 4, 0.01, 1), P('hue1', 'Color 1 Hue', 0, 360, 1, 140), P('hue2', 'Color 2 Hue', 0, 360, 1, 280), P('sat', 'Saturation', 0, 1, 0.01, 0.85),
      P('height', 'Curtain Height', 0.05, 1, 0.01, 0.45), P('pos', 'Vertical Position', 0, 1, 0.001, 0.35), P('wave', 'Waviness', 0, 4, 0.01, 1), P('freq', 'Frequency', 0.2, 10, 0.01, 2),
      P('speed', 'Speed', 0, 5, 0.01, 0.4), P('detail', 'Ray Detail', 0, 1, 0.01, 0.6), P('seed', 'Seed', 0, 1000, 1, 0), P('combine', 'Combine (0 Screen · 1 Add · 2 Only)', 0, 2, 1, 0)],
    `uniform float u_p_bright, u_p_hue1, u_p_hue2, u_p_sat, u_p_height, u_p_pos, u_p_wave, u_p_freq, u_p_speed, u_p_detail, u_p_seed, u_p_combine;
    void main(){ vec4 o=T(u_orig,v_uv); float t=u_time*u_p_speed+u_p_seed; float x=v_uv.x*u_p_freq; float base=u_p_pos+sn(x+t*0.5,u_p_seed)*0.12*u_p_wave+sn(x*2.3-t,u_p_seed+2.0)*0.05*u_p_wave;
      float y=(v_uv.y-base)/u_p_height; float body=smoothstep(-0.05,0.08,y)*exp(-max(y,0.0)*3.0); float rays=mix(1.0,0.4+0.6*vn(vec2(v_uv.x*120.0*u_p_detail+t*2.0,t)),u_p_detail);
      float a=body*rays; vec3 col=mix(hsv2rgb(vec3(u_p_hue1/360.0,u_p_sat,1.0)),hsv2rgb(vec3(u_p_hue2/360.0,u_p_sat,1.0)),clamp(y,0.0,1.0))*a*u_p_bright;
      vec3 r=u_p_combine<0.5?1.0-(1.0-o.rgb)*(1.0-clamp(col,0.0,1.0)):u_p_combine<1.5?o.rgb+col:col; gl_FragColor=vec4(clamp(r,0.0,1.0),u_p_combine>1.5?clamp(a,0.0,1.0):o.a); }`),
  PX('pro_bcc_rain', 'BCC Rain', 'generate', 'BCC Rain: layered rain streaks with density, angle, speed, length, size, depth layers, opacity and blur.',
    [P('density', 'Density', 0, 1, 0.01, 0.5), P('angle', 'Angle', -60, 60, 0.5, 12), P('speed', 'Speed', 0, 5, 0.01, 1.5), P('length', 'Drop Length', 0.005, 0.3, 0.001, 0.06),
      P('size', 'Drop Width (px)', 0.3, 6, 0.01, 1), P('layers', 'Depth Layers', 1, 4, 1, 3), P('opacity', 'Opacity', 0, 1, 0.01, 0.6), P('bright', 'Drop Brightness', 0, 2, 0.01, 0.9),
      P('darken', 'Darken Scene', 0, 1, 0.01, 0.15), P('seed', 'Seed', 0, 1000, 1, 0)],
    `uniform float u_p_density, u_p_angle, u_p_speed, u_p_length, u_p_size, u_p_layers, u_p_opacity, u_p_bright, u_p_darken, u_p_seed;
    void main(){ vec4 o=T(u_orig,v_uv); vec3 c=o.rgb*(1.0-u_p_darken); float asp=u_res.x/u_res.y; float r=0.0;
      for(int L=0;L<4;L++){ if(float(L)>=u_p_layers) break; float fl=float(L); float sc=1.0+fl*0.7; vec2 p=rot2((v_uv-0.5)*vec2(asp,1.0),u_p_angle*0.0174533)*sc;
        float cols=u_res.x/(14.0*sc); float cx=floor(p.x*cols); float fx=fract(p.x*cols); float rnd=h21(vec2(cx,fl+u_p_seed)); if(rnd>u_p_density) continue;
        float y=fract(p.y/1.0+u_time*u_p_speed*(0.8+rnd*0.6)/sc+rnd*7.0); float len=u_p_length*(0.6+rnd)/sc;
        float w=u_p_size/14.0; r+=smoothstep(w,0.0,abs(fx-0.5))*smoothstep(len,0.0,y)*smoothstep(0.0,len*0.2,y)/(1.0+fl*0.6); }
      c=mix(c,vec3(u_p_bright),clamp(r*u_p_opacity,0.0,1.0)); gl_FragColor=vec4(c,o.a); }`),
  PX('pro_bcc_starfield', 'BCC Starfield', 'generate', 'BCC Starfield: 3D star fly-through with density, speed, size, twinkle, streak, colour and center.',
    [P('density', 'Star Density', 0, 1, 0.01, 0.5), P('speed', 'Fly Speed', -5, 5, 0.01, 0.6), P('size', 'Star Size', 0.2, 6, 0.01, 1.2), P('streak', 'Streak Length', 0, 1, 0.01, 0.2),
      P('twinkle', 'Twinkle', 0, 1, 0.01, 0.3), P('hue', 'Color Hue', 0, 360, 1, 210), P('sat', 'Color Variation', 0, 1, 0.01, 0.3), P('bright', 'Brightness', 0, 4, 0.01, 1), ...CTR,
      P('combine', 'Combine (0 Screen · 1 Only)', 0, 1, 1, 0), P('seed', 'Seed', 0, 1000, 1, 0)],
    `uniform float u_p_density, u_p_speed, u_p_size, u_p_streak, u_p_twinkle, u_p_hue, u_p_sat, u_p_bright, u_p_cx, u_p_cy, u_p_combine, u_p_seed;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(asp,1.0); float r=length(q), a=atan(q.y,q.x); vec3 col=vec3(0.0);
      for(int L=0;L<4;L++){ float fl=float(L); float z=fract(u_time*u_p_speed*0.25+fl*0.25); float sc=mix(8.0,0.6,z); float A=a*40.0/6.2832; float ca=floor(A+fl*13.0); float rr=r*sc;
        float rad=h21(vec2(ca,fl+u_p_seed)); if(h21(vec2(ca,fl+u_p_seed+3.0))>u_p_density) continue; float da=(fract(A+fl*13.0)-0.5)*6.2832/40.0*r*u_res.y;
        float dr=(rr-rad*1.4)*u_res.y/sc; float st=1.0+u_p_streak*z*80.0; float d=length(vec2(da,dr/st)); float b=smoothstep(u_p_size*(0.5+z*1.5),0.0,d)*z*(1.0-u_p_twinkle*0.5*(1.0+sin(u_time*10.0+ca)));
        col+=hsv2rgb(vec3(fract(u_p_hue/360.0+(rad-0.5)*u_p_sat),u_p_sat*0.6,1.0))*b; }
      col*=u_p_bright; vec3 rr2=u_p_combine<0.5?1.0-(1.0-o.rgb)*(1.0-clamp(col,0.0,1.0)):col; gl_FragColor=vec4(clamp(rr2,0.0,1.0),u_p_combine<0.5?o.a:1.0); }`),
  PX('pro_bcc_particles', 'BCC Particle Emitter', 'generate', 'BCC Particle Emitter: point/line emitter with birth rate, velocity, spread, gravity, life, size, fade, colour over life and turbulence.',
    [P('ex', 'Emitter X', -0.5, 1.5, 0.001, 0.5), P('ey', 'Emitter Y', -0.5, 1.5, 0.001, 0.8), P('ew', 'Emitter Width', 0, 2, 0.001, 0.05), P('rate', 'Birth Rate', 0, 1, 0.01, 0.6),
      P('vel', 'Velocity', 0, 2, 0.001, 0.4), P('dir', 'Direction', -180, 180, 0.5, 90), P('spread', 'Spread', 0, 360, 0.5, 40), P('gravity', 'Gravity', -2, 2, 0.001, 0.3),
      P('life', 'Life (s)', 0.1, 6, 0.01, 1.6), P('size', 'Size (px)', 0.5, 40, 0.1, 4), P('sizeEnd', 'Size at Death', 0, 3, 0.01, 0.3), P('turb', 'Turbulence', 0, 1, 0.01, 0.2),
      P('hue', 'Birth Hue', 0, 360, 1, 40), P('hueEnd', 'Death Hue', 0, 360, 1, 0), P('sat', 'Saturation', 0, 1, 0.01, 0.8), P('bright', 'Brightness', 0, 4, 0.01, 1.2), P('seed', 'Random Seed', 0, 1000, 1, 0)],
    `uniform float u_p_ex, u_p_ey, u_p_ew, u_p_rate, u_p_vel, u_p_dir, u_p_spread, u_p_gravity, u_p_life, u_p_size, u_p_sizeEnd, u_p_turb, u_p_hue, u_p_hueEnd, u_p_sat, u_p_bright, u_p_seed;
    void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y; vec3 col=vec3(0.0);
      for(int i=0;i<120;i++){ float fi=float(i); if(h21(vec2(fi,u_p_seed+0.5))>u_p_rate) continue; float ph=h21(vec2(fi,u_p_seed+1.0)); float age=fract(u_time/u_p_life+ph); float cyc=floor(u_time/u_p_life+ph);
        float r1=h21(vec2(fi,cyc+u_p_seed+2.0)), r2=h21(vec2(fi,cyc+u_p_seed+3.0)), r3=h21(vec2(fi,cyc+u_p_seed+4.0)); float t=age*u_p_life;
        float ang=(u_p_dir+(r1-0.5)*u_p_spread)*0.0174533; vec2 v=vec2(cos(ang),-sin(ang))*u_p_vel*(0.6+0.8*r2);
        vec2 p=vec2(u_p_ex+(r3-0.5)*u_p_ew,u_p_ey)+(v*t+vec2(0.0,0.5*u_p_gravity*t*t))/vec2(asp,1.0); p+=vec2(sn(t*3.0,fi),sn(t*3.0,fi+7.0))*u_p_turb*0.05;
        float sz=u_p_size*mix(1.0,u_p_sizeEnd,age); float d=length((v_uv-p)*u_res); float b=smoothstep(sz,0.0,d)*(1.0-age)*smoothstep(0.0,0.05,age);
        col+=hsv2rgb(vec3(mix(u_p_hue,u_p_hueEnd,age)/360.0,u_p_sat,1.0))*b; }
      col*=u_p_bright; gl_FragColor=vec4(clamp(o.rgb+col,0.0,1.0),max(o.a,clamp(luma(col),0.0,1.0))); }`, true),
  PX('pro_bcc_chroma_key', 'BCC Chroma Key', 'stylize', 'BCC Chroma Key: key colour, tolerance, softness, choke, spill suppression, view matte and invert.',
    [P('hue', 'Key Hue', 0, 360, 1, 120), P('satMin', 'Min Saturation', 0, 1, 0.01, 0.2), P('tol', 'Hue Tolerance', 0, 180, 0.5, 30), P('soft', 'Softness', 0, 90, 0.5, 15),
      P('lumaMin', 'Luma Low', 0, 1, 0.01, 0.05), P('lumaMax', 'Luma High', 0, 1, 0.01, 0.98), P('choke', 'Matte Choke', -1, 1, 0.01, 0), P('spill', 'Spill Suppression', 0, 1, 0.01, 0.7),
      P('view', 'Output (0 Result · 1 Matte)', 0, 1, 1, 0), P('invert', 'Invert Key', 0, 1, 1, 0)],
    `uniform float u_p_hue, u_p_satMin, u_p_tol, u_p_soft, u_p_lumaMin, u_p_lumaMax, u_p_choke, u_p_spill, u_p_view, u_p_invert;
    vec3 rgb2hsv(vec3 c){ vec4 K=vec4(0.0,-1.0/3.0,2.0/3.0,-1.0); vec4 p=mix(vec4(c.bg,K.wz),vec4(c.gb,K.xy),step(c.b,c.g)); vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r)); float d=q.x-min(q.w,q.y); return vec3(abs(q.z+(q.w-q.y)/(6.0*d+1e-10)),d/(q.x+1e-10),q.x); }
    void main(){ vec4 o=T(u_orig,v_uv); vec3 h=rgb2hsv(o.rgb); float dh=abs(fract(h.x-u_p_hue/360.0+0.5)-0.5)*360.0;
      float k=(1.0-smoothstep(u_p_tol,u_p_tol+u_p_soft+0.001,dh))*smoothstep(u_p_satMin*0.5,u_p_satMin+0.05,h.y)*step(u_p_lumaMin,h.z)*step(h.z,u_p_lumaMax);
      float a=clamp((1.0-k)+u_p_choke*0.5*(1.0-k)-u_p_choke*0.5*k,0.0,1.0); if(u_p_invert>0.5) a=1.0-a; a*=o.a;
      vec3 kc=hsv2rgb(vec3(u_p_hue/360.0,1.0,1.0)); vec3 c=o.rgb; float sp=max(0.0,dot(c,kc)/dot(kc,kc)-max(max(c.r*(1.0-kc.r),c.g*(1.0-kc.g)),c.b*(1.0-kc.b))); c-=kc*sp*u_p_spill;
      gl_FragColor= u_p_view>0.5? vec4(vec3(a),1.0) : vec4(c*a,a); }`),
  PX('pro_bcc_pixel_sorter', 'BCC Pixel Sorter', 'stylize', 'BCC Pixel Sorter: smears pixel runs along a direction where brightness is inside a threshold range, with length, angle and randomness.',
    [P('lo', 'Threshold Low', 0, 1, 0.01, 0.35), P('hi', 'Threshold High', 0, 1, 0.01, 1), P('length', 'Sort Length (px)', 1, 600, 1, 120), P('angle', 'Sort Angle', -180, 180, 0.5, 90),
      P('random', 'Randomness', 0, 1, 0.01, 0.4), P('reverse', 'Reverse Order', 0, 1, 1, 0), P('rate', 'Animate Rate', 0, 30, 0.1, 0), P('seed', 'Seed', 0, 1000, 1, 0), MIXP],
    `uniform float u_p_lo, u_p_hi, u_p_length, u_p_angle, u_p_random, u_p_reverse, u_p_rate, u_p_seed, u_p_mix;
    void main(){ vec4 o=T(u_orig,v_uv); float a=u_p_angle*0.0174533; vec2 d=vec2(cos(a),sin(a))/u_res; vec2 pr=rot2(v_uv*u_res,-a); float line=floor(pr.y);
      float fr=floor(u_time*u_p_rate)+u_p_seed; float len=u_p_length*(1.0-u_p_random*h21(vec2(line,fr))); float sgn=u_p_reverse>0.5?-1.0:1.0; vec3 best=o.rgb; float bl=luma(o.rgb);
      for(int i=1;i<=48;i++){ vec3 s=T(u_orig,v_uv-d*sgn*float(i)/48.0*len).rgb; float l=luma(s); if(l<u_p_lo||l>u_p_hi) break; if(l>bl){ best=s; bl=l; } }
      float m=step(u_p_lo,luma(o.rgb))*step(luma(o.rgb),u_p_hi); vec3 c=mix(o.rgb,best,m); ${OUT} }`),
  PX('pro_bcc_beat_reactor', 'BCC Beat Reactor', 'motion', 'BCC Beat Reactor: BPM-driven pulse of zoom, brightness, shake, RGB split and blur with attack/decay envelope.',
    [P('bpm', 'BPM', 30, 300, 0.1, 120), P('offset', 'Beat Offset (s)', 0, 4, 0.001, 0), P('sub', 'Beats per Pulse', 0.25, 8, 0.25, 1), P('attack', 'Attack', 0, 1, 0.01, 0.05), P('decay', 'Decay', 0.01, 1, 0.01, 0.35),
      P('zoom', 'Zoom Amount', 0, 0.5, 0.001, 0.08), P('bright', 'Brightness Amount', 0, 2, 0.01, 0.3), P('shake', 'Shake (px)', 0, 80, 0.1, 6), P('rgb', 'RGB Split (px)', 0, 60, 0.1, 6), ...CTR, P('seed', 'Seed', 0, 1000, 1, 0)],
    `uniform float u_p_bpm, u_p_offset, u_p_sub, u_p_attack, u_p_decay, u_p_zoom, u_p_bright, u_p_shake, u_p_rgb, u_p_cx, u_p_cy, u_p_seed;
    void main(){ float per=60.0/u_p_bpm*u_p_sub; float t=mod(u_time-u_p_offset,per)/per; float beat=floor((u_time-u_p_offset)/per);
      float env=t<u_p_attack?t/max(u_p_attack,0.001):exp(-(t-u_p_attack)/max(u_p_decay,0.001)*3.0);
      vec2 c0=vec2(u_p_cx,u_p_cy); vec2 sh=(vec2(h21(vec2(beat,u_p_seed)),h21(vec2(beat,u_p_seed+1.0)))-0.5)*2.0*u_p_shake*env/u_res;
      vec2 uv=c0+(v_uv-c0)/(1.0+u_p_zoom*env)+sh; float rs=u_p_rgb*env/u_res.x;
      vec4 o=T(u_orig,uv); vec3 c=vec3(T(u_orig,uv+vec2(rs,0.0)).r,o.g,T(u_orig,uv-vec2(rs,0.0)).b)*(1.0+u_p_bright*env); gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
)

export const FX_PACK_DEFS: EffectDef[] = EFFECTS.map(e => ({ ...e.def, pack: 'Studio FX' }))
const BY_TYPE = new Map(EFFECTS.map(e => [e.def.type, e]))
export function isPackEffect(type: string) { return BY_TYPE.has(type) }
// built-in effects (registered in effects.ts, not part of the pack) that need several passes:
// a round Gaussian Blur is two separable passes (the one-pass layer shader only blurs along a
// direction, so on its own it drew nothing)
const BUILTIN_MULTI: PackEffect[] = [
  { def: { type: 'gaussian_blur', name: 'Gaussian Blur', category: 'motion', description: '', params: [P('amount', 'Radius (px)', 0, 40, 0.5, 6)] }, passes: blurPair(1, p => p.amount ?? 6) },
]
const MULTI = new Map<string, PackEffect>([...BY_TYPE, ...BUILTIN_MULTI.map(e => [e.def.type, e] as const)])

const VS = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`

interface Target { fbo: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number }

/** Runs pack effect chains on layer textures. One per WebGL context. */
export class FxChain {
  private progs = new Map<string, { p: WebGLProgram; loc: Map<string, WebGLUniformLocation | null> } | null>()
  private pool: Target[] = []
  private inUse = new Set<Target>()
  private vbo: WebGLBuffer
  constructor(private gl: WebGLRenderingContext) {
    this.vbo = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  }

  private prog(fs: string) {
    if (this.progs.has(fs)) return this.progs.get(fs)!
    const gl = this.gl
    const mk = (t: number, s: string) => { const sh = gl.createShader(t)!; gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { console.warn('[fxpack]', gl.getShaderInfoLog(sh)); return null } return sh }
    const v = mk(gl.VERTEX_SHADER, VS), f = mk(gl.FRAGMENT_SHADER, fs)
    if (!v || !f) { this.progs.set(fs, null); return null }
    const p = gl.createProgram()!
    gl.attachShader(p, v); gl.attachShader(p, f)
    gl.bindAttribLocation(p, 0, 'a_pos')
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { this.progs.set(fs, null); return null }
    const e = { p, loc: new Map<string, WebGLUniformLocation | null>() }
    this.progs.set(fs, e)
    return e
  }

  private target(w: number, h: number): Target {
    let t = this.pool.find(x => !this.inUse.has(x) && x.w === w && x.h === h)
    if (!t) {
      const gl = this.gl
      const tex = gl.createTexture()!
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      const fbo = gl.createFramebuffer()!
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      t = { fbo, tex, w, h }
      this.pool.push(t)
      if (this.pool.length > 48) { const old = this.pool.shift()!; gl.deleteTexture(old.tex); gl.deleteFramebuffer(old.fbo) }
    }
    this.inUse.add(t)
    return t
  }

  private mkTarget(w: number, h: number): Target {
    const gl = this.gl
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    return { fbo, tex, w, h }
  }
  private freeTarget(t: Target) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fbo) }

  /** Last two inputs of each history effect (cur = this frame, prev = the frame before). */
  private hist = new Map<string, { cur: Target; prev: Target; tc: number; tp: number }>()
  /**
   * Remember `input` as the frame at time `t` of `key` and return the frame before it,
   * or null when the previous render was not the previous frame (seek, scrub, first frame).
   */
  private history(key: string, input: WebGLTexture, w: number, h: number, t: number): WebGLTexture | null {
    const gl = this.gl
    let e = this.hist.get(key)
    if (e && (e.cur.w !== w || e.cur.h !== h)) { this.freeTarget(e.cur); this.freeTarget(e.prev); this.hist.delete(key); e = undefined }
    if (!e) {
      e = { cur: this.mkTarget(w, h), prev: this.mkTarget(w, h), tc: NaN, tp: NaN }
      this.hist.set(key, e)
      if (this.hist.size > 12) { const [k0, old] = this.hist.entries().next().value!; this.freeTarget(old.cur); this.freeTarget(old.prev); this.hist.delete(k0) }
    }
    if (!(Math.abs(t - e.tc) < 1e-4)) {
      // a new frame: the stored one becomes the previous frame
      const x = e.prev; e.prev = e.cur; e.cur = x; e.tp = e.tc; e.tc = t
      const pr = this.prog(HEAD + 'void main(){ gl_FragColor = texture2D(u_tex, v_uv); }')
      if (pr) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, e.cur.fbo)
        gl.viewport(0, 0, w, h)
        gl.useProgram(pr.p)
        if (!pr.loc.has('u_tex')) pr.loc.set('u_tex', gl.getUniformLocation(pr.p, 'u_tex'))
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, input); gl.uniform1i(pr.loc.get('u_tex')!, 0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }
    }
    const dt = e.tc - e.tp
    return dt > 1e-4 && dt <= 0.1 ? e.prev.tex : null
  }

  /** True when the layer has at least one enabled pack effect. */
  static wants(effects: EffectInstance[]) { return effects.some(e => e.enabled && MULTI.has(e.type)) }

  /**
   * Run all enabled pack effects of the layer, in stack order, on `src`.
   * Returns the processed texture (valid until the next apply()).
   */
  apply(src: WebGLTexture, srcW: number, srcH: number, maxW: number, effects: EffectInstance[], localTime: number, compTime: number, extra: { matte?: WebGLTexture | null; key?: string } = {}): WebGLTexture {
    const gl = this.gl
    this.inUse.clear()
    const k = Math.min(1, maxW / Math.max(1, srcW))
    const W = Math.max(2, Math.round(srcW * k)), H = Math.max(2, Math.round(srcH * k))
    let cur = src
    gl.disable(gl.BLEND)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    for (const inst of effects) {
      if (!inst.enabled) continue
      const fx = MULTI.get(inst.type)
      if (!fx) continue
      if (inst.type === 'gaussian_blur' && (evalEffectParam(inst, 'amount', localTime) ?? 6) < 0.25) continue // no blur at this time
      if ((inst.type === 'sx_cutout' || inst.type === 'sx_char_recolor' || inst.type === 'sx_ai_matte') && !extra.matte) continue // not baked yet → pass-through
      const params: Record<string, number> = {}
      for (const pd of fx.def.params) params[pd.key] = evalEffectParam(inst, pd.key, localTime) ?? pd.default // older projects miss newer params
      const orig = cur
      // previous frame of this effect's input (motion-based effects); none → no motion
      const histTex = fx.history ? (this.history(`${extra.key ?? ''}:${inst.id}`, orig, W, H, compTime) ?? orig) : orig
      const outs: WebGLTexture[] = []
      let prev = cur
      fx.passes.forEach((pass, i) => {
        const pr = this.prog(pass.fs)
        if (!pr) return
        const s = pass.scale ?? 1
        const t = this.target(Math.max(2, Math.round(W * s)), Math.max(2, Math.round(H * s)))
        const pick = (x: Src | undefined): WebGLTexture => x === undefined || x === 'prev' ? prev : x === 'orig' ? orig : x === 'matte' ? (extra.matte ?? orig) : x === 'hist' ? histTex : outs[x] ?? prev
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo)
        gl.viewport(0, 0, t.w, t.h)
        gl.useProgram(pr.p)
        const L = (n: string) => { if (!pr.loc.has(n)) pr.loc.set(n, gl.getUniformLocation(pr.p, n)); return pr.loc.get(n)! }
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, pick(pass.input)); gl.uniform1i(L('u_tex'), 0)
        gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, orig); gl.uniform1i(L('u_orig'), 6)
        gl.activeTexture(gl.TEXTURE7); gl.bindTexture(gl.TEXTURE_2D, pass.aux !== undefined ? pick(pass.aux) : orig); gl.uniform1i(L('u_aux'), 7)
        gl.uniform2f(L('u_res'), t.w, t.h)
        gl.uniform1f(L('u_time'), compTime)
        gl.uniform2f(L('u_dir'), pass.dir?.[0] ?? 0, pass.dir?.[1] ?? 0)
        gl.uniform1f(L('u_radius'), (pass.radius?.(params) ?? 0) * s * k)
        for (const [key, v] of Object.entries(params)) gl.uniform1f(L(`u_p_${key}`), v)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        outs.push(t.tex)
        prev = t.tex
      })
      cur = prev
      // AE Effect Opacity: blend this effect's result with its input
      const fxOp = effectOpacity(inst, localTime)
      if (fxOp < 0.999) {
        const pr = this.prog(OPACITY_FS)
        if (pr) {
          const t = this.target(W, H)
          gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo)
          gl.viewport(0, 0, t.w, t.h)
          gl.useProgram(pr.p)
          const L = (n: string) => { if (!pr.loc.has(n)) pr.loc.set(n, gl.getUniformLocation(pr.p, n)); return pr.loc.get(n)! }
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, cur); gl.uniform1i(L('u_tex'), 0)
          gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, orig); gl.uniform1i(L('u_orig'), 6)
          gl.uniform1f(L('u_op'), fxOp)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
          cur = t.tex
        }
      }
    }
    gl.activeTexture(gl.TEXTURE0)
    return cur
  }
}
