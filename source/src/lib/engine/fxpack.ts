/**
 * ANIME STUDIO — "Studio FX" pack: multi-pass GPU effects in the spirit of the
 * big third-party AE suites (glows, light rays, flares, glitch, shockwaves…).
 *
 * Each effect is a small chain of fragment passes run on the LAYER texture
 * before the main compositor program draws it, so effects can sample freely
 * (multi-pass blurs, ring samples, displacement). Passes render into pooled
 * FBOs at a fraction of the source resolution where quality allows.
 */
import type { EffectDef, EffectInstance } from './types'
import { evalEffectParam } from './keyframes'

type Src = 'orig' | 'prev' | 'matte' | number // number = output of pass N; 'matte' = AI cut-out matte
interface Pass { fs: string; scale?: number; input?: Src; aux?: Src; dir?: [number, number]; radius?: (p: Record<string, number>) => number }
interface PackEffect { def: EffectDef; passes: Pass[] }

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

const EFFECTS: PackEffect[] = [
  // ------------------------------------------------------------- glows
  {
    def: {
      type: 'sx_deep_glow', name: 'Super Glow', category: 'lighting', heavy: true,
      description: 'Physically-inspired multi-radius glow. Bright parts bloom far beyond the layer — the classic anime highlight.',
      params: [P('threshold', 'Threshold', 0, 1, 0.01, 0.55), P('radius', 'Radius', 1, 80, 1, 30), P('intensity', 'Exposure', 0, 6, 0.05, 1.6),
        P('hue', 'Tint Hue', 0, 360, 1, 275), P('tint', 'Tint Amount', 0, 1, 0.01, 0.35), P('chroma', 'Aberration', 0, 1, 0.01, 0.2)],
    },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `uniform float u_p_threshold; void main(){ vec4 c=T(u_orig,v_uv); float l=luma(c.rgb); float b=smoothstep(u_p_threshold, u_p_threshold+0.25, l); gl_FragColor=vec4(c.rgb*b*c.a, b*c.a); }` },
      ...blurPair(0.5, p => p.radius * 0.5),
      ...blurPair(0.25, p => p.radius),
      { input: 2, aux: 4, fs: HEAD + `uniform float u_p_intensity, u_p_hue, u_p_tint, u_p_chroma;
        void main(){ vec4 o=T(u_orig,v_uv); vec2 d=(v_uv-0.5)*0.01*u_p_chroma;
        vec3 a=vec3(T(u_tex,v_uv+d).r, T(u_tex,v_uv).g, T(u_tex,v_uv-d).b);
        vec3 b=vec3(T(u_aux,v_uv+d*2.0).r, T(u_aux,v_uv).g, T(u_aux,v_uv-d*2.0).b);
        vec3 g=(a*0.6+b*1.4)*u_p_intensity; vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,1.0,1.0));
        g=mix(g, g*tint*1.6, u_p_tint);
        vec3 col=o.rgb + g*(1.0-o.rgb*0.35);
        gl_FragColor=vec4(col, max(o.a, clamp(luma(g),0.0,1.0))); }` },
    ],
  },
  {
    def: {
      type: 'sx_edge_glow', name: 'Neon Edge Glow', category: 'lighting', heavy: true,
      description: 'Finds edges and lights them like neon tubes (great on line art and text).',
      params: [P('width', 'Edge Width', 0.5, 6, 0.1, 1.5), P('radius', 'Glow Radius', 1, 60, 1, 18), P('intensity', 'Intensity', 0, 5, 0.05, 1.8), P('hue', 'Hue', 0, 360, 1, 285), P('cycle', 'Hue Cycle (°/s)', 0, 360, 1, 0), P('keep', 'Keep Source', 0, 1, 0.01, 1)],
    },
    passes: [
      { input: 'orig', fs: HEAD + `uniform float u_p_width, u_p_hue, u_p_cycle;
        void main(){ vec2 px=u_p_width/u_res; float a=0.0;
        float c=luma(T(u_orig,v_uv).rgb)+T(u_orig,v_uv).a;
        for(int i=0;i<8;i++){ float ang=float(i)*0.785398; vec2 o=vec2(cos(ang),sin(ang))*px; vec4 s=T(u_orig,v_uv+o); a=max(a, abs(luma(s.rgb)+s.a-c)); }
        float e=smoothstep(0.08,0.45,a); vec3 col=hsv2rgb(vec3(fract((u_p_hue+u_time*u_p_cycle)/360.0),0.85,1.0));
        gl_FragColor=vec4(col*e, e); }` },
      ...blurPair(0.5, p => p.radius),
      { input: 2, aux: 0, fs: HEAD + `uniform float u_p_intensity, u_p_keep;
        void main(){ vec4 o=T(u_orig,v_uv); vec4 g=T(u_tex,v_uv)*u_p_intensity; vec4 e=T(u_aux,v_uv);
        vec3 col=o.rgb*u_p_keep + g.rgb + e.rgb; gl_FragColor=vec4(col, clamp(max(o.a*u_p_keep, max(g.a,e.a)),0.0,1.0)); }` },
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
      params: [P('x', 'Position X', -0.2, 1.2, 0.005, 0.75), P('y', 'Position Y', -0.2, 1.2, 0.005, 0.25), P('intensity', 'Brightness', 0, 3, 0.05, 1), P('hue', 'Hue', 0, 360, 1, 205), P('streak', 'Anamorphic Streak', 0, 2, 0.05, 1), P('ghosts', 'Ghosts', 0, 2, 0.05, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_x, u_p_y, u_p_intensity, u_p_hue, u_p_streak, u_p_ghosts;
      void main(){ vec4 o=T(u_orig,v_uv); float ar=u_res.x/u_res.y; vec2 p=vec2(u_p_x,u_p_y); vec2 d=(v_uv-p)*vec2(ar,1.0);
      float r=length(d); vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,0.6,1.0));
      vec3 f=vec3(1.0,0.95,0.85)*exp(-r*18.0)*1.6 + tint*exp(-r*5.0)*0.35;
      f+=tint*exp(-abs(d.y)*90.0)*exp(-abs(d.x)*1.6)*u_p_streak*0.9;
      vec2 axis=vec2(0.5)-p;
      for(int i=1;i<=5;i++){ float k=float(i)*0.38; vec2 g=(v_uv-(p+axis*k*1.4))*vec2(ar,1.0); float gr=length(g); float sz=0.02+0.03*fract(k*3.7);
        f+=hsv2rgb(vec3(fract(u_p_hue/360.0+k*0.15),0.7,1.0))*smoothstep(sz,sz*0.6,gr)*0.25*u_p_ghosts; }
      f+=tint*smoothstep(0.012,0.0,abs(r-0.28))*0.25*u_p_ghosts;
      f*=u_p_intensity; gl_FragColor=vec4(o.rgb+f*(1.0-o.rgb*0.4), max(o.a,clamp(luma(f),0.0,1.0))); }` }],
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
      vec2 dist(vec2 uv, float k){ vec2 d=uv-0.5; float r2=dot(d,d); return 0.5+d*(1.0+k*r2)/u_p_zoom; }
      void main(){ vec2 a=dist(v_uv,u_p_amount); vec2 b=dist(v_uv,u_p_amount*(1.0+0.08*u_p_fringe)); vec2 c=dist(v_uv,u_p_amount*(1.0-0.08*u_p_fringe));
      vec4 g=T(u_orig,a); float out_=step(0.0,a.x)*step(a.x,1.0)*step(0.0,a.y)*step(a.y,1.0);
      gl_FragColor=vec4(T(u_orig,b).r,g.g,T(u_orig,c).b,g.a)*out_; }` }],
  },
  {
    def: {
      type: 'sx_kaleido', name: 'Kaleidoscope', category: 'distortion',
      description: 'Mirrored radial segments — psychedelic openings and transitions.',
      params: [P('segments', 'Segments', 2, 16, 1, 6), P('rotation', 'Rotation (°)', -360, 360, 1, 0), P('zoom', 'Zoom', 0.3, 3, 0.01, 1)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_segments, u_p_rotation, u_p_zoom;
      void main(){ float ar=u_res.x/u_res.y; vec2 d=(v_uv-0.5)*vec2(ar,1.0)/u_p_zoom; float r=length(d); float a=atan(d.y,d.x)+radians(u_p_rotation);
      float seg=6.28318/u_p_segments; a=mod(a,seg); a=abs(a-seg*0.5); vec2 p=vec2(cos(a),sin(a))*r; gl_FragColor=T(u_orig,0.5+p/vec2(ar,1.0)); }` }],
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
      params: [P('amount', 'Amount', 0, 1, 0.01, 0.4), P('blocks', 'Block Count', 2, 60, 1, 18), P('speed', 'Speed', 0, 30, 0.5, 12), P('shift', 'RGB Shift', 0, 0.1, 0.001, 0.02)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_blocks, u_p_speed, u_p_shift;
      void main(){ float t=floor(u_time*u_p_speed); vec2 b=floor(v_uv*vec2(u_p_blocks,u_p_blocks*0.6)); float n=hash(b+t);
      vec2 uv=v_uv; if(n<u_p_amount*0.5){ uv.x+=(hash(b*1.7+t)-0.5)*0.15*u_p_amount; }
      float line=hash(vec2(floor(v_uv.y*120.0),t)); if(line<u_p_amount*0.12) uv.x+=(line-0.05)*0.4;
      float s=u_p_shift*(n<u_p_amount?1.0:0.25);
      vec4 g=T(u_orig,uv); gl_FragColor=vec4(T(u_orig,uv+vec2(s,0.0)).r,g.g,T(u_orig,uv-vec2(s,0.0)).b,g.a); }` }],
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
      params: [P('amount', 'Offset (px)', 0, 60, 0.5, 12), P('speed', 'Speed', 0, 40, 0.5, 14), P('angle', 'Angle', 0, 360, 1, 0)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_speed, u_p_angle;
      void main(){ float t=floor(u_time*u_p_speed); float j=(hash(vec2(t,1.7))-0.5)*2.0; float a=radians(u_p_angle)+j;
      vec2 o=vec2(cos(a),sin(a))*u_p_amount*(0.5+abs(j))/u_res; vec4 c=T(u_orig,v_uv);
      gl_FragColor=vec4(T(u_orig,v_uv+o).r,c.g,T(u_orig,v_uv-o).b,c.a); }` }],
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
      params: [P('amount', 'Amount', 0, 1, 0.01, 0.7), P('threshold', 'Threshold', 0, 1, 0.01, 0.6), P('length', 'Length', 0, 0.5, 0.005, 0.15), P('angle', 'Angle', 0, 360, 1, 90)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_amount, u_p_threshold, u_p_length, u_p_angle;
      void main(){ vec4 c=T(u_orig,v_uv); vec2 dir=vec2(cos(radians(u_p_angle)),-sin(radians(u_p_angle)))*u_p_length; vec3 best=c.rgb; float bl=luma(c.rgb);
      for(int i=1;i<=16;i++){ vec3 s=T(u_orig,v_uv-dir*float(i)/16.0).rgb; float l=luma(s); if(l>u_p_threshold && l>bl){ best=s; bl=l; } }
      gl_FragColor=vec4(mix(c.rgb,best,u_p_amount),c.a); }` }],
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
      params: [P('lines', 'Line Strength', 0, 3, 0.05, 1.2), P('paper', 'Paper Mix', 0, 1, 0.01, 0.6), P('width', 'Line Width', 0.5, 4, 0.1, 1.2)],
    },
    passes: [{ input: 'orig', fs: HEAD + `uniform float u_p_lines, u_p_paper, u_p_width;
      void main(){ vec2 px=u_p_width/u_res; vec4 c=T(u_orig,v_uv);
      float gx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb)-luma(T(u_orig,v_uv-vec2(px.x,0.0)).rgb);
      float gy=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb)-luma(T(u_orig,v_uv-vec2(0.0,px.y)).rgb);
      float e=clamp(length(vec2(gx,gy))*u_p_lines*3.0,0.0,1.0); vec3 paper=mix(c.rgb,vec3(0.96,0.94,0.9),u_p_paper);
      gl_FragColor=vec4(mix(paper,vec3(0.05),e),c.a); }` }],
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
        // pinning: fade the displacement to 0 at pinned edges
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
      params: [P('radius', 'Blur Radius', 0, 80, 0.5, 14), P('blades', 'Iris Blades (0 = round)', 0, 9, 1, 0), P('rotation', 'Iris Rotation', 0, 360, 1, 0),
        P('thr', 'Highlight Threshold', 0, 1, 0.01, 0.75), P('gain', 'Highlight Gain', 0, 6, 0.05, 2), P('mix', 'Mix with Original', 0, 1, 0.01, 1)],
    },
    passes: [
      { input: 'orig', scale: 0.5, fs: HEAD + `uniform float u_p_thr, u_p_gain;
      void main(){ vec4 c=T(u_orig,v_uv); float l=dot(c.rgb,vec3(0.299,0.587,0.114)); float h=smoothstep(u_p_thr,1.0,l);
        gl_FragColor=vec4(c.rgb*(1.0+u_p_gain*h)/(1.0+u_p_gain*0.35), c.a); }` },
      { scale: 0.5, radius: p => (p.radius ?? 14) * 0.5, fs: HEAD + `uniform float u_p_blades, u_p_rotation, u_p_gain;
      void main(){ vec2 px=1.0/u_res; vec4 acc=vec4(0.0); float ws=0.0; float N=max(3.0,u_p_blades); float rot=u_p_rotation*0.0174533;
        for(int i=0;i<96;i++){ float fi=float(i); float r=sqrt((fi+0.5)/96.0); float th=fi*2.39996323;
          if(u_p_blades>2.5){ float seg=6.2831853/N; float a=mod(th-rot,seg)-seg*0.5; r*=cos(seg*0.5)/cos(a); }
          vec4 t=T(u_tex, v_uv+vec2(cos(th),sin(th))*r*u_radius*px); float w=1.0+dot(t.rgb,vec3(0.33))*u_p_gain*0.5; acc+=t*w; ws+=w; }
        gl_FragColor=acc/ws; }` },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_mix, u_p_gain;
      void main(){ vec4 o=T(u_orig,v_uv); vec4 b=T(u_aux,v_uv); b.rgb*=(1.0+u_p_gain*0.35)/(1.0+u_p_gain*0.12); gl_FragColor=vec4(mix(o.rgb,clamp(b.rgb,0.0,1.0),u_p_mix), mix(o.a,b.a,u_p_mix)); }` },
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
      void main(){
        vec4 c = T(u_orig, v_uv);
        float m = T(u_aux, v_uv).r;
        float a = smoothstep(u_p_choke - u_p_feather, u_p_choke + u_p_feather, m);
        // local background colour: ring samples where the matte says "background"
        vec2 px = 1.0 / u_res;
        vec3 bg = vec3(0.0); float bw = 0.0;
        for (int i = 0; i < 16; i++) {
          float ang = float(i) * 0.3927;
          for (int r = 1; r <= 2; r++) {
            vec2 o = vec2(cos(ang), sin(ang)) * u_radius * float(r) * 0.5 * px;
            float mm = T(u_aux, v_uv + o).r;
            float w = 1.0 - smoothstep(0.05, 0.3, mm);
            bg += T(u_orig, v_uv + o).rgb * w; bw += w;
          }
        }
        bool hasBg = bw > 0.5;
        bg = hasBg ? bg / bw : vec3(0.0);
        // screen key colour: auto = local background, or a pure green/blue screen
        vec3 key = u_p_keyMode < 1.5 ? bg : u_p_keyMode < 2.5 ? vec3(0.1, 0.75, 0.2) : vec3(0.1, 0.25, 0.85);
        bool keyOn = u_p_keyMode > 0.5 && (u_p_keyMode > 1.5 || hasBg);
        if (keyOn) {
          // chroma distance in CbCr (like a colour keyer); only trust saturated keys
          vec2 kc = cbcr(key); float ks = length(kc);
          if (ks > 0.06) {
            float d = length(cbcr(c.rgb) - kc) / ks;
            float km = smoothstep(0.25, 0.75, d);
            a = mix(a, a * km, u_p_keyAssist);
          }
        }
        vec3 col = c.rgb;
        // edge colour decontamination: remove the background that bled into soft edges
        if (hasBg && a > 0.02 && a < 0.98) {
          vec3 un = (col - (1.0 - a) * bg) / max(a, 0.05);
          col = mix(col, clamp(un, 0.0, 1.0), u_p_decontam);
        }
        // spill suppression toward the dominant screen channel
        vec3 sk = keyOn ? key : bg;
        if (u_p_despill > 0.0 && (keyOn || hasBg)) {
          if (sk.g > sk.r && sk.g > sk.b) { float lim = max(col.r, col.b) * 0.5 + (col.r + col.b) * 0.25; col.g = mix(col.g, min(col.g, lim), u_p_despill); }
          else if (sk.b > sk.r && sk.b > sk.g) { float lim = max(col.r, col.g) * 0.5 + (col.r + col.g) * 0.25; col.b = mix(col.b, min(col.b, lim), u_p_despill); }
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
      { fs: BLUR, scale: 0.25, dir: [1, 0], radius: p => (p.width ?? 0.3) * (p.wx ?? 1) * 80 },
      { fs: BLUR, scale: 0.25, dir: [0, 1], radius: p => (p.width ?? 0.3) * (p.wy ?? 1) * 80 },
      { input: 2, aux: 4, fs: HEAD + `uniform float u_p_bright, u_p_hue, u_p_sat, u_p_fromSrc, u_p_combine, u_p_only;
        void main(){ vec4 o=T(u_orig,v_uv); vec3 g=(T(u_tex,v_uv).rgb*0.55+T(u_aux,v_uv).rgb*0.9)*u_p_bright;
          vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); vec3 mono=vec3(luma(g))*tint; g=mix(mono*1.2,g*mix(vec3(1.0),tint,u_p_sat),u_p_fromSrc);
          vec3 base=u_p_only>0.5?vec3(0.0):o.rgb; vec3 r=u_p_combine>0.5?base+g:1.0-(1.0-base)*(1.0-clamp(g,0.0,1.0));
          gl_FragColor=vec4(clamp(r,0.0,1.0), max(o.a, clamp(luma(g),0.0,1.0))); }` },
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
        col+=tint*u_p_rays*pow(abs(cos(th*u_p_nrays*0.5)),20.0)*exp(-r*5.0);
        float sa=u_p_streakAng*0.0174533; vec2 sd=vec2(cos(sa),sin(sa)); float along=abs(dot(d,sd)), across=abs(dot(d,vec2(-sd.y,sd.x)));
        col+=mix(tint,vec3(0.6,0.8,1.0),0.5)*u_p_streak*exp(-across*120.0/u_p_scale)*exp(-along*2.5/u_p_scale);
        col+=tint*u_p_ring*smoothstep(0.03,0.0,abs(r-0.35))*0.6;
        vec2 axis=vec2(0.5)-L; for(int i=1;i<=5;i++){ float fi=float(i); vec2 gp=L+axis*(fi*0.45); vec2 gd=v_uv-gp; gd.x*=asp; float gr=length(gd)/u_p_scale;
          float sz=0.02+0.03*fract(fi*0.37); col+=hsv2rgb(vec3(fract(u_p_hue/360.0+fi*0.13),0.6,1.0))*u_p_ghosts*0.35*smoothstep(sz,sz*0.6,gr); }
        gl_FragColor=vec4(clamp(o.rgb+col*u_p_bright,0.0,1.0),o.a); }` }] },
  { def: { type: 'pro_s_rays', name: 'S_Rays', category: 'lighting', heavy: true, description: 'Sapphire S_Rays: volumetric light rays streaming from bright areas away from a center point.',
      params: [P('cx', 'Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Center Y', -0.5, 1.5, 0.001, 0.4), P('length', 'Ray Length', 0, 1, 0.005, 0.4), P('bright', 'Brightness', 0, 6, 0.01, 1),
        P('thr', 'Threshold', 0, 1, 0.01, 0.5), P('gamma', 'Threshold Gamma', 0.1, 4, 0.01, 1), P('fromSrc', 'Color From Source', 0, 1, 0.01, 1), P('hue', 'Color Hue', 0, 360, 1, 45), P('sat', 'Color Saturation', 0, 1, 0.01, 0.3),
        P('only', 'Rays Only', 0, 1, 1, 0)] },
    passes: [
      { input: 'orig', scale: 0.5, fs: GLOWPASS() },
      { scale: 0.5, fs: HEAD + `uniform float u_p_cx, u_p_cy, u_p_length;
        void main(){ vec2 c=vec2(u_p_cx,u_p_cy); vec4 acc=vec4(0.0); float w=0.0; for(int i=0;i<48;i++){ float t=float(i)/47.0; float k=1.0-u_p_length*t; float wi=1.0-t*0.85; acc+=T(u_tex,c+(v_uv-c)*k)*wi; w+=wi; } gl_FragColor=acc/w; }` },
      { input: 'orig', aux: 1, fs: HEAD + `uniform float u_p_bright, u_p_fromSrc, u_p_hue, u_p_sat, u_p_only;
        void main(){ vec4 o=T(u_orig,v_uv); vec3 g=T(u_aux,v_uv).rgb*u_p_bright*2.0; vec3 tint=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); g=mix(vec3(luma(g))*tint,g,u_p_fromSrc);
          vec3 base=u_p_only>0.5?vec3(0.0):o.rgb; gl_FragColor=vec4(clamp(1.0-(1.0-base)*(1.0-clamp(g,0.0,1.0)),0.0,1.0),max(o.a,clamp(luma(g),0.0,1.0))); }` },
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
        vec3 c=vec3(T(u_orig,uv+vec2(u_p_bleed*0.01*hit,0.0)).r, T(u_orig,uv).g, T(u_orig,uv-vec2(u_p_bleed*0.01*hit,0.0)).b);
        if(hit>0.5 && u_p_quant>0.0){ float q=mix(32.0,4.0,u_p_quant); c=floor(c*q)/q; }
        gl_FragColor=vec4(c,T(u_orig,v_uv).a); }` }] },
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
        vec2 step=dir*u_p_amount/u_res.x*2.0; vec3 acc=vec3(0.0), w=vec3(0.0);
        for(int i=0;i<16;i++){ float t=float(i)/15.0-0.5; vec3 sc = u_p_rainbow>0.5 ? clamp(abs(fract(t+0.5+vec3(0.0,0.667,0.333))*6.0-3.0)-1.0,0.0,1.0) : vec3(step(t,-0.17), step(-0.17,t)*step(t,0.17), step(0.17,t));
          acc+=T(u_orig,v_uv+step*t).rgb*sc; w+=sc; }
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

export const FX_PACK_DEFS: EffectDef[] = EFFECTS.map(e => ({ ...e.def, pack: 'Studio FX' }))
const BY_TYPE = new Map(EFFECTS.map(e => [e.def.type, e]))
export function isPackEffect(type: string) { return BY_TYPE.has(type) }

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

  /** True when the layer has at least one enabled pack effect. */
  static wants(effects: EffectInstance[]) { return effects.some(e => e.enabled && BY_TYPE.has(e.type)) }

  /**
   * Run all enabled pack effects of the layer, in stack order, on `src`.
   * Returns the processed texture (valid until the next apply()).
   */
  apply(src: WebGLTexture, srcW: number, srcH: number, maxW: number, effects: EffectInstance[], localTime: number, compTime: number, extra: { matte?: WebGLTexture | null } = {}): WebGLTexture {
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
      const fx = BY_TYPE.get(inst.type)
      if (!fx) continue
      if ((inst.type === 'sx_cutout' || inst.type === 'sx_char_recolor' || inst.type === 'sx_ai_matte') && !extra.matte) continue // not baked yet → pass-through
      const params: Record<string, number> = {}
      for (const pd of fx.def.params) params[pd.key] = evalEffectParam(inst, pd.key, localTime) ?? pd.default // older projects miss newer params
      const orig = cur
      const outs: WebGLTexture[] = []
      let prev = cur
      fx.passes.forEach((pass, i) => {
        const pr = this.prog(pass.fs)
        if (!pr) return
        const s = pass.scale ?? 1
        const t = this.target(Math.max(2, Math.round(W * s)), Math.max(2, Math.round(H * s)))
        const pick = (x: Src | undefined): WebGLTexture => x === undefined || x === 'prev' ? prev : x === 'orig' ? orig : x === 'matte' ? (extra.matte ?? orig) : outs[x] ?? prev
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
    }
    gl.activeTexture(gl.TEXTURE0)
    return cur
  }
}
