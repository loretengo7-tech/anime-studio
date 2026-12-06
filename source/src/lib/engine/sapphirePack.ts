/**
 * ANIME STUDIO — "Sapphire & BCC FX" pack (part A): lighting, blur, distort.
 *
 * Native GLSL recreations in the spirit of the Sapphire / BCC premium suites.
 * Original implementations (no third-party code), same pass system as fxpack.ts.
 * Part B (color / keys / generate / stylize / time / wipes) lives in sapphirePack2.ts.
 */
import { P, CTR, MIXP, SH, blur2, X, OUTM, type SxEffect } from './sfxShared'
import { PREMIUM_B } from './sapphirePack2'

export const PREMIUM_A: SxEffect[] = [
  // ================================================================ Lighting
  {
    def: {
      type: 'sx_glow_beautiful', name: 'S_BeautifulGlow', category: 'lighting', heavy: true,
      description: 'Glow difuso estilo S_BeautifulGlow: difusión suave multi-escala con saturación del glow y mezcla ajustables.',
      params: [P('threshold', 'Threshold', 0, 1, 0.01, 0.55), P('radius', 'Radius (px)', 2, 120, 1, 24), P('intensity', 'Intensity', 0, 3, 0.01, 1), P('sat', 'Glow Saturation', 0, 1, 0.01, 0.35), MIXP],
    },
    passes: [
      { input: 'orig', scale: 0.35, fs: SH + `uniform float u_p_threshold; void main(){ vec4 o=T(u_orig,v_uv); float w=smoothstep(u_p_threshold,u_p_threshold+0.25,luma(o.rgb)); gl_FragColor=vec4(o.rgb*w,1.0); }` },
      ...blur2(0.35, p => p.radius ?? 24),
      { fs: SH + `uniform float u_p_intensity,u_p_sat,u_p_mix; void main(){ vec4 o=T(u_orig,v_uv); vec3 g=T(u_tex,v_uv).rgb; g=mix(vec3(luma(g)),g,u_p_sat); vec3 c=o.rgb+g*u_p_intensity; ` + OUTM + ` }` },
    ],
  } as SxEffect,
  X('sx_glow_hotspots', 'S_Hotspots', 'lighting',
    'S_Hotspots: detecta las zonas más brillantes del cuadro y les agrega un halo de color que pulsa suavemente.', [
    P('threshold', 'Threshold', 0, 1, 0.01, 0.6), P('intensity', 'Intensity', 0, 3, 0.01, 0.8),
    P('hue', 'Hue (deg)', 0, 360, 1, 40), P('sat', 'Saturation', 0, 1, 0.01, 0.6), MIXP,
  ], `uniform float u_p_threshold,u_p_intensity,u_p_hue,u_p_sat,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb); float m=smoothstep(u_p_threshold,u_p_threshold+0.15,l);
vec3 col=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0));
vec3 c=o.rgb+col*m*m*u_p_intensity*(0.7+0.3*sin(u_time*2.0)); ` + OUTM + ` }`),
  X('sx_glow_streaks', 'S_Streaks', 'lighting',     'S_Streaks: rayos alargados que salen de las áreas brillantes en una dirección, con caída de intensidad.', [
    P('angle', 'Angle (deg)', 0, 360, 1, 0), P('length', 'Length (px)', 1, 200, 1, 40),
    P('threshold', 'Threshold', 0, 1, 0.01, 0.5), P('intensity', 'Intensity', 0, 3, 0.01, 0.7), MIXP,
  ], `uniform float u_p_angle,u_p_length,u_p_threshold,u_p_intensity,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; float an=u_p_angle*0.0174533; vec2 d=vec2(cos(an),sin(an));
vec3 acc=vec3(0.0);
for(int i=1;i<=16;i++){ float fi=float(i)/16.0*u_p_length; vec3 a=T(u_orig,v_uv+d*fi*px).rgb; vec3 b=T(u_orig,v_uv-d*fi*px).rgb;
float wa=1.0-float(i)/16.0;
acc+=a*max(0.0,luma(a)-u_p_threshold)*wa+b*max(0.0,luma(b)-u_p_threshold)*wa; }
vec3 c=o.rgb+acc*u_p_intensity*0.25; ` + OUTM + ` }`, true),
  X('sx_drops_lens', 'S_Drops', 'lighting',
    'S_Drops: gotas de lluvia sobre el lente, con refracción, dos capas de profundidad y animación de caída.', [
    P('count', 'Drops (grid)', 4, 40, 1, 14), P('speed', 'Fall Speed', 0, 3, 0.01, 0.6),
    P('refract', 'Refraction', 0, 2, 0.01, 0.8), P('seed', 'Seed', 0, 100, 1, 0), MIXP,
  ], `uniform float u_p_count,u_p_speed,u_p_refract,u_p_seed,u_p_mix;
float dropLayer(vec2 uv, float n, float sc){ vec2 asp=vec2(u_res.x/u_res.y,1.0);
vec2 g=uv*asp*n; vec2 id=floor(g), f=fract(g);
float sd=h21(id+u_p_seed*7.0+sc); if(sd<0.35) return 0.0;
vec2 cc=vec2(h21(id+1.3+sc),h21(id+2.7+sc))*0.6+0.2;
float y=fract(f.y - u_time*u_p_speed*(0.5+sd));
float d=length(vec2(f.x-cc.x, y-cc.y));
float r=0.10+0.10*h21(id+4.1+sc);
return smoothstep(r,r*0.15,d); }
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res;
float b=dropLayer(v_uv,u_p_count,1.0)*0.7+dropLayer(v_uv*1.7+0.31,u_p_count,2.0)*0.5;
vec2 dir=normalize(v_uv-vec2(0.5)+vec2(1e-5));
vec3 c=T(u_orig,v_uv-dir*b*u_p_refract*px.x*40.0).rgb+b*0.06; ` + OUTM + ` }`),
  X('sx_glow_blink', 'S_Blink', 'lighting',
    'S_Blink: hace parpadear las luces de la imagen a una cadencia elegida (central, media o rápida).', [
    P('rate', 'Blinks / sec', 0.1, 20, 0.1, 2), P('amount', 'Brightness', 0, 2, 0.01, 0.5),
    P('threshold', 'Threshold', 0, 1, 0.01, 0.45),
    P('mode', 'Blink Speed', 0, 2, 1, 0, ['Center', 'Mid', 'Fast']), MIXP,
  ], `uniform float u_p_rate,u_p_amount,u_p_threshold,u_p_mode,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb); float ph=u_time*u_p_rate; float bl;
if(u_p_mode<0.5) bl=step(0.5,fract(ph));
else if(u_p_mode<1.5) bl=step(0.5,fract(ph*3.0));
else bl=0.5+0.5*sin(ph*6.28318);
float m=smoothstep(u_p_threshold,u_p_threshold+0.2,l);
vec3 c=o.rgb*(1.0+u_p_amount*bl*m); ` + OUTM + ` }`),
  X('sx_glow_aura_fx', 'S_GlowAura', 'lighting',     'S_GlowAura: aura de energía coloreada trazada sobre los bordes del sujeto, con pulso animado.', [
    P('threshold', 'Edge Threshold', 0, 1, 0.01, 0.35), P('intensity', 'Intensity', 0, 3, 0.01, 1),
    P('hue', 'Aura Hue (deg)', 0, 360, 1, 210), P('pulse', 'Pulse Speed', 0, 8, 0.1, 2), MIXP,
  ], `uniform float u_p_threshold,u_p_intensity,u_p_hue,u_p_pulse,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res;
float l0=luma(o.rgb);
float lx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb); float ly=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb);
float lx2=luma(T(u_orig,v_uv-vec2(px.x,0.0)).rgb); float ly2=luma(T(u_orig,v_uv-vec2(0.0,px.y)).rgb);
float e=(abs(lx-l0)+abs(ly-l0)+abs(lx2-l0)+abs(ly2-l0))*2.0;
e*=smoothstep(u_p_threshold-0.1,u_p_threshold+0.15,max(l0,max(lx,ly)));
vec3 col=hsv2rgb(vec3(u_p_hue/360.0,0.9,1.0));
float pl=0.7+0.3*sin(u_time*u_p_pulse);
vec3 c=o.rgb+col*e*u_p_intensity*pl; ` + OUTM + ` }`, true),
  {
    def: {
      type: 'sx_halo_soft', name: 'BCC Halo', category: 'lighting', heavy: true,
      description: 'BCC Halo: halo suave alrededor de las siluetas oscuras (glow invertido), típico look de contraluz etéreo.',
      params: [P('threshold', 'Dark Threshold', 0, 1, 0.01, 0.35), P('radius', 'Radius (px)', 2, 100, 1, 20), P('intensity', 'Intensity', 0, 3, 0.01, 0.8), P('hue', 'Hue (deg)', 0, 360, 1, 45), P('sat', 'Saturation', 0, 1, 0.01, 0.5), MIXP],
    },
    passes: [
      { input: 'orig', scale: 0.35, fs: SH + `uniform float u_p_threshold; void main(){ vec4 o=T(u_orig,v_uv); float w=smoothstep(u_p_threshold,0.0,luma(o.rgb)); gl_FragColor=vec4(vec3(w),1.0); }` },
      ...blur2(0.35, p => p.radius ?? 20),
      { fs: SH + `uniform float u_p_intensity,u_p_hue,u_p_sat,u_p_mix; void main(){ vec4 o=T(u_orig,v_uv); float g=T(u_tex,v_uv).r; vec3 col=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0)); vec3 c=o.rgb+col*g*u_p_intensity; ` + OUTM + ` }` },
    ],
  } as SxEffect,
  X('sx_glint_rainbow', 'S_GlintRainbow', 'lighting',
    'S_GlintRainbow: destellos con dispersión cromática arcoíris sobre las luces más brillantes.', [
    P('threshold', 'Threshold', 0, 1, 0.01, 0.65), P('intensity', 'Intensity', 0, 3, 0.01, 1),
    P('freq', 'Rainbow Freq', 1, 30, 0.5, 9), P('center', 'Spread', 0, 1, 0.01, 0.3), MIXP,
  ], `uniform float u_p_threshold,u_p_intensity,u_p_freq,u_p_center,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb); float m=smoothstep(u_p_threshold,u_p_threshold+0.2,l);
float r=length(v_uv-vec2(0.5))*(1.0+u_p_center*4.0);
vec3 rb=hsv2rgb(vec3(fract(r*u_p_freq*0.1+u_time*0.02),0.8,1.0));
vec3 c=o.rgb+rb*m*m*u_p_intensity; ` + OUTM + ` }`),
  X('sx_starburst_fx', 'S_Starburst', 'lighting',
    'S_Starburst: estrellas de picos que irradian desde puntos de luz brillantes (4/6/8 puntas).', [
    P('spikes', 'Spikes', 3, 12, 1, 6), P('angle', 'Angle (deg)', 0, 360, 1, 0),
    P('width', 'Spike Width', 0, 1, 0.01, 0.35), P('threshold', 'Threshold', 0, 1, 0.01, 0.6),
    P('intensity', 'Intensity', 0, 3, 0.01, 1), MIXP,
  ], `uniform float u_p_spikes,u_p_angle,u_p_width,u_p_threshold,u_p_intensity,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb); float m=smoothstep(u_p_threshold,u_p_threshold+0.2,l);
vec2 q=(v_uv-vec2(0.5))*vec2(u_res.x/u_res.y,1.0);
float th=atan(q.y,q.x)+u_p_angle*0.0174533; float n=max(3.0,u_p_spikes);
float star=pow(max(0.0,cos(th*n*0.5)),max(1.0,u_p_width*60.0));
float r=length(q); star*=exp(-r*6.0);
vec3 c=o.rgb+vec3(1.0,0.95,0.85)*star*m*u_p_intensity; ` + OUTM + ` }`),
  X('sx_flare_advanced', 'BCC Lens Flare Advanced', 'lighting',
    'BCC Lens Flare Advanced: flare completo con núcleo, streak anamórfico, fantasmas y anillo de halo.', [
    P('x', 'Source X', -0.5, 1.5, 0.001, 0.3), P('y', 'Source Y', -0.5, 1.5, 0.001, 0.4),
    P('intensity', 'Intensity', 0, 3, 0.01, 1), P('streak', 'Streak Length', 0, 1, 0.01, 0.5),
    P('ghosts', 'Ghosts', 0, 2, 0.01, 0.7), P('halo', 'Halo Ring', 0, 2, 0.01, 0.5),
    P('hue', 'Hue (deg)', 0, 360, 1, 200), MIXP,
  ], `uniform float u_p_x,u_p_y,u_p_intensity,u_p_streak,u_p_ghosts,u_p_halo,u_p_hue,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float asp=u_res.x/u_res.y;
vec2 s=vec2(u_p_x,u_p_y);
vec2 q=v_uv-s; q.x*=asp;
float d=length(q);
float core=exp(-d*d*140.0);
float streak=exp(-abs(q.y)*40.0)*exp(-abs(q.x)/(0.05+u_p_streak*0.5))*u_p_streak;
vec3 c=o.rgb+vec3(1.0,0.9,0.7)*core*u_p_intensity+vec3(0.7,0.8,1.0)*streak*u_p_intensity;
vec2 axis=(vec2(0.5)-s)*1.6;
for(int i=1;i<=5;i++){ float t=float(i)/5.0; vec2 gp=s+axis*t;
vec2 gq=v_uv-gp; gq.x*=asp;
float gd=length(gq);
float gs=exp(-gd*gd/(0.004+0.01*float(i)));
vec3 gc=hsv2rgb(vec3(fract(u_p_hue/360.0+float(i)*0.14),0.55,1.0));
c+=gc*gs*u_p_ghosts*u_p_intensity*0.4; }
vec2 cq=v_uv-s; cq.x*=asp;
float hr=abs(length(cq)-0.3)*10.0;
c+=hsv2rgb(vec3(u_p_hue/360.0,0.5,1.0))*exp(-hr*hr)*u_p_halo*u_p_intensity*0.5; ` + OUTM + ` }`),
  X('sx_spotlight_soft', 'S_SpotLight', 'lighting',
    'S_SpotLight: foco elíptico suave que ilumina una zona y oscurece los bordes del cuadro.', [
    ...CTR, P('radius', 'Radius', 0.05, 1.5, 0.01, 0.45), P('soft', 'Edge Softness', 0.01, 1, 0.01, 0.35),
    P('gain', 'Inner Gain', -1, 2, 0.01, 0.35), P('dark', 'Outer Dark', 0, 1, 0.01, 0.35), MIXP,
  ], `uniform float u_p_cx,u_p_cy,u_p_radius,u_p_soft,u_p_gain,u_p_dark,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(u_res.x/u_res.y,1.0);
float m=1.0-smoothstep(u_p_radius-u_p_soft,u_p_radius+0.001,length(q));
vec3 c=o.rgb*(1.0+u_p_gain*m-u_p_dark*(1.0-m)); ` + OUTM + ` }`),

  // ================================================================ Blur / Focus
  {
    def: {
      type: 'sx_defocus_iris', name: 'S_Defocus Iris', category: 'motion', heavy: true,
      description: 'S_Defocus: desenfoque de lente real con resaltado de luces — el bokeh "caro" de las suites premium.',
      params: [P('radius', 'Defocus (px)', 0, 80, 1, 18), P('hi', 'Highlight Boost', 0, 2, 0.01, 0.6), MIXP],
    },
    passes: [
      ...blur2(0.6, p => p.radius ?? 18),
      { fs: SH + `uniform float u_p_hi,u_p_mix; void main(){ vec4 o=T(u_orig,v_uv); vec3 b=T(u_tex,v_uv).rgb; float lb=luma(b), lo=luma(o.rgb); vec3 c=b+(lb-lo)*u_p_hi*max(0.0,lb-0.5)*2.0; ` + OUTM + ` }` },
    ],
  } as SxEffect,
  {
    def: {
      type: 'sx_bokeh_shape', name: 'BCC Bokeh Shape', category: 'motion', heavy: true,
      description: 'BCC Bokeh: desenfoque con forma de iris (círculo, triángulo, cuadrado, penta o hexágono) solo sobre las luces.',
      params: [P('radius', 'Bokeh (px)', 1, 60, 1, 14),
        P('shape', 'Iris Shape', 0, 4, 1, 0, ['Circle', 'Triangle', 'Square', 'Pentagon', 'Hexagon']),
        P('threshold', 'Highlight Threshold', 0, 1, 0.01, 0.55), P('intensity', 'Intensity', 0, 3, 0.01, 1), MIXP],
    },
    passes: [
      { input: 'orig', fs: SH + `uniform float u_p_radius,u_p_shape,u_p_threshold,u_p_intensity,u_p_mix;
void main(){ vec2 px=1.0/u_res*u_p_radius; vec4 acc=vec4(0.0);
float sides=u_p_shape+2.0;
for(int i=0;i<16;i++){ float a=float(i)/16.0*6.28318;
float r=1.0;
if(u_p_shape>0.5){ float sides2=u_p_shape+2.0; r=cos(3.14159/sides2)/cos(mod(a,6.28318/sides2)-3.14159/sides2); }
vec4 s=T(u_orig,v_uv+vec2(cos(a),sin(a))*r*px);
acc+=s*smoothstep(u_p_threshold,u_p_threshold+0.2,luma(s.rgb)); }
vec4 o=T(u_orig,v_uv);
vec3 c=o.rgb+acc.rgb*(u_p_intensity/16.0); ` + OUTM + ` }` },
    ],
  } as SxEffect,
  X('sx_rack_focus_pro', 'S_Rack Focus', 'motion',     'S_Rack Focus: foco dividido por bandas — una franja nítida y el resto desenfocado, para foco selectivo rápido.', [
    P('focus', 'Focus Position', 0, 1, 0.01, 0.5), P('range', 'Focus Range', 0.05, 0.5, 0.01, 0.18),
    P('radius', 'Defocus (px)', 0, 40, 1, 12), MIXP,
  ], `uniform float u_p_focus,u_p_range,u_p_radius,u_p_mix;
void main(){ vec2 px=1.0/u_res;
float band=abs(v_uv.y-u_p_focus)/max(u_p_range,0.01);
float amt=clamp(band,0.0,1.0)*u_p_radius;
vec4 acc=vec4(0.0);
for(int i=0;i<12;i++){ float a=float(i)/12.0*6.28318;
float rr=amt*(0.4+0.6*h21(vec2(float(i),3.7)));
acc+=T(u_orig,v_uv+vec2(cos(a),sin(a))*rr*px); }
vec4 o=T(u_orig,v_uv);
vec3 c=acc.rgb/12.0; ` + OUTM + ` }`, true),
  X('sx_cross_blur', 'S_CrossBlur', 'motion',     'S_CrossBlur: desenfoque cruzado con radios independientes para horizontal y vertical.', [
    P('h', 'Horizontal (px)', 0, 40, 0.5, 6), P('v', 'Vertical (px)', 0, 40, 0.5, 0), MIXP,
  ], `uniform float u_p_h,u_p_v,u_p_mix;
void main(){ vec2 px=1.0/u_res; vec4 acc=vec4(0.0); float w=0.0;
for(int i=-8;i<=8;i++){ float fi=float(i); float gw=exp(-fi*fi/20.0);
acc+=T(u_orig,v_uv+vec2(fi*u_p_h*px.x,0.0))*gw;
acc+=T(u_orig,v_uv+vec2(0.0,fi*u_p_v*px.y))*gw;
w+=gw*2.0; }
vec4 o=T(u_orig,v_uv);
vec3 c=acc.rgb/w; ` + OUTM + ` }`, true),
  X('sx_smear_dir', 'S_BlurMotion Smear', 'motion',     'S_BlurMotion: barrido direccional con caída ajustable — el smear largo de paneos rápidos.', [
    P('angle', 'Angle (deg)', 0, 360, 1, 0), P('length', 'Smear (px)', 0, 120, 1, 14),
    P('falloff', 'Falloff', 0, 1, 0.01, 0.4), MIXP,
  ], `uniform float u_p_angle,u_p_length,u_p_falloff,u_p_mix;
void main(){ vec2 px=1.0/u_res; float an=u_p_angle*0.0174533; vec2 d=vec2(cos(an),sin(an));
vec4 acc=vec4(0.0); float w=0.0;
for(int i=0;i<24;i++){ float t=float(i)/23.0-0.5;
float wi=1.0-abs(t)*u_p_falloff;
acc+=T(u_orig,v_uv-d*t*u_p_length*px)*wi; w+=wi; }
vec4 o=T(u_orig,v_uv);
vec3 c=acc.rgb/max(w,0.001); ` + OUTM + ` }`, true),
  X('sx_prism_split', 'BCC Prism', 'motion',
    'BCC Prism: separación prismática de canales con dispersión de color en los bordes.', [
    P('angle', 'Angle (deg)', 0, 360, 1, 0), P('distance', 'Distance (px)', 0, 40, 0.5, 8),
    P('dispersion', 'Dispersion', 0, 1, 0.01, 0.3), MIXP,
  ], `uniform float u_p_angle,u_p_distance,u_p_dispersion,u_p_mix;
void main(){ vec2 px=1.0/u_res; float an=u_p_angle*0.0174533; vec2 d=vec2(cos(an),sin(an));
float r=u_p_distance*px.x; vec4 o=T(u_orig,v_uv);
vec3 c; c.r=T(u_orig,v_uv+d*r*1.15).r; c.g=o.g; c.b=T(u_orig,v_uv-d*r*0.85).b;
c+=vec3(0.3,0.5,1.0)*u_p_dispersion*0.12*(luma(c)-luma(o.rgb)); ` + OUTM + ` }`),
  {
    def: {
      type: 'sx_soft_focus', name: 'S_SoftFocus', category: 'motion', heavy: true,
      description: 'S_Soft Focus: difusión de lente con mezcla screen — suaviza la piel y hace flotar las luces.',
      params: [P('radius', 'Radius (px)', 0, 40, 1, 10), P('amount', 'Diffusion', 0, 2, 0.01, 0.8), MIXP],
    },
    passes: [
      ...blur2(0.5, p => p.radius ?? 10),
      { fs: SH + `uniform float u_p_amount,u_p_mix; void main(){ vec4 o=T(u_orig,v_uv); vec3 b=clamp(T(u_tex,v_uv).rgb*u_p_amount,0.0,1.0); vec3 c=1.0-(1.0-o.rgb)*(1.0-b); ` + OUTM + ` }` },
    ],
  } as SxEffect,
  {
    def: {
      type: 'sx_iso_blur_pro', name: 'S_Blur Isotropic', category: 'motion', heavy: true,
      description: 'S_Blur: gaussiano isotrópico de alta calidad (dos pasadas separables) para radios grandes sin artefactos.',
      params: [P('radius', 'Radius (px)', 0, 120, 1, 8), MIXP],
    },
    passes: [...blur2(1, p => p.radius ?? 8),
      { fs: SH + `uniform float u_p_mix; void main(){ vec4 o=T(u_orig,v_uv); vec3 c=T(u_tex,v_uv).rgb; ` + OUTM + ` }` },
    ],
  } as SxEffect,
  X('sx_radial_mix', 'S_RadialBlur Pro', 'motion',     'S_RadialBlur: mezcla de zoom y giro radial alrededor de un centro ajustable.', [
    ...CTR, P('zoom', 'Zoom', -100, 100, 0.5, 0), P('spin', 'Spin', -100, 100, 0.5, 0), MIXP,
  ], `uniform float u_p_cx,u_p_cy,u_p_zoom,u_p_spin,u_p_mix;
void main(){ vec2 c2=vec2(u_p_cx,u_p_cy);
vec4 acc=vec4(0.0);
for(int i=1;i<=16;i++){ float t=float(i)/16.0;
vec2 q=v_uv-c2; q=q/(1.0+t*u_p_zoom*0.05); q=rot2(q,t*u_p_spin*0.02);
acc+=T(u_orig,c2+q); }
vec4 o=T(u_orig,v_uv);
vec3 c=acc.rgb/16.0; ` + OUTM + ` }`, true),

  // ================================================================ Distort / Warp
  X('sx_warp_puffs', 'S_WarpPuffs', 'distortion',     'S_WarpPuffs: borbotones de turbulencia rodando sobre la imagen, con evolución y velocidad animables.', [
    P('amount', 'Amplitude', 0, 100, 1, 25), P('frequency', 'Frequency', 0.5, 20, 0.1, 4),
    P('speed', 'Speed', 0, 3, 0.01, 0.5), P('evolution', 'Evolution', -3, 3, 0.05, 1), MIXP,
  ], `uniform float u_p_amount,u_p_frequency,u_p_speed,u_p_evolution,u_p_mix;
void main(){ vec2 q=rot2(v_uv*vec2(u_res.x/u_res.y,1.0)*u_p_frequency,u_p_evolution);
float t=u_time*u_p_speed;
vec2 d=vec2(fbm(q+vec2(t,0.0))-0.5, fbm(q.yx*1.3+7.7+vec2(-t*0.7,t))-0.5);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,v_uv+d*(u_p_amount/300.0)).rgb; ` + OUTM + ` }`, true),
  X('sx_warp_chroma', 'S_WarpChroma', 'distortion',
    'S_WarpChroma: desplaza cada canal RGB con ruido distinto — tinta que "flota" entre canales.', [
    P('amount', 'Amplitude', 0, 100, 1, 18), P('frequency', 'Frequency', 0.5, 20, 0.1, 3),
    P('speed', 'Speed', 0, 3, 0.01, 0.4), P('seed', 'Seed', 0, 100, 1, 0), MIXP,
  ], `uniform float u_p_amount,u_p_frequency,u_p_speed,u_p_seed,u_p_mix;
void main(){ vec2 q=v_uv*u_p_frequency+u_p_seed*0.13; float t=u_time*u_p_speed;
vec2 off=vec2(fbm(q+vec2(t,0.0))-0.5, fbm(q.yx+vec2(0.0,t)+3.3)-0.5)*(u_p_amount/150.0);
vec4 o=T(u_orig,v_uv);
vec3 c; c.r=T(u_orig,v_uv+off*1.2).r; c.g=T(u_orig,v_uv+off).g; c.b=T(u_orig,v_uv-off*0.8).b; ` + OUTM + ` }`),
  X('sx_warp_polar', 'S_WarpPolar', 'distortion',
    'S_WarpPolar: convierte coordenadas rectangulares en polares (y viceversa) — el efecto túnel de AE.', [
    P('amount', 'Amount', 0, 1, 0.01, 1),
    P('mirror', 'Type', 0, 1, 1, 0, ['Rect to Polar', 'Polar to Rect']), MIXP,
  ], `uniform float u_p_amount,u_p_mirror,u_p_mix;
void main(){ vec2 q=v_uv-vec2(0.5); q.x*=u_res.x/u_res.y;
float r=length(q)*2.0; float th=atan(q.y,q.x)/6.28318+0.5;
vec2 pol=vec2(th,clamp(r,0.0,1.0));
if(u_p_mirror>0.5) pol=vec2(pol.y,pol.x);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,mix(v_uv,pol,u_p_amount)).rgb; ` + OUTM + ` }`),
  X('sx_warp_liquid', 'S_WarpLiquid', 'distortion',     'S_WarpLiquid: derretimiento líquido con ruido en dos escalas — masa que se deforma lentamente.', [
    P('amount', 'Amplitude', 0, 100, 1, 20), P('frequency', 'Frequency', 0.5, 15, 0.1, 2.5),
    P('speed', 'Speed', 0, 3, 0.01, 0.35), MIXP,
  ], `uniform float u_p_amount,u_p_frequency,u_p_speed,u_p_mix;
void main(){ vec2 q=v_uv*vec2(u_res.x/u_res.y,1.0)*u_p_frequency; float t=u_time*u_p_speed;
vec2 d=vec2(fbm(q+t)-0.5, fbm(q.yx*1.4-t*0.8+2.2)-0.5);
d+=vec2(fbm(q*2.6-t*1.3)-0.5, fbm(q*2.6+13.1-t)-0.5)*0.4;
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,v_uv+d*(u_p_amount/200.0)).rgb; ` + OUTM + ` }`, true),
  X('sx_warp_heat', 'S_HeatHaze', 'distortion',
    'S_HeatHaze: espejismo de calor ascendente, más fuerte hacia arriba del cuadro.', [
    P('amount', 'Amplitude', 0, 100, 1, 22), P('frequency', 'Frequency', 0.5, 15, 0.1, 3),
    P('speed', 'Speed', 0, 3, 0.01, 0.8), MIXP,
  ], `uniform float u_p_amount,u_p_frequency,u_p_speed,u_p_mix;
void main(){ float t=u_time*u_p_speed;
vec2 q=v_uv*vec2(u_res.x/u_res.y,1.0)*u_p_frequency;
float n=fbm(q+vec2(0.0,-t)); float n2=fbm(q*2.0+vec2(3.1,-t*1.6));
vec2 d=vec2(n-0.5,(n2-0.5)*0.4)*(u_p_amount/120.0)*smoothstep(0.0,0.8,v_uv.y);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,v_uv+d).rgb; ` + OUTM + ` }`),
  X('sx_warp_dream', 'S_WarpDream', 'distortion',
    'S_WarpDream: ondulación suave y etérea con ruido de fondo — el look de sueño/flasheo onírico.', [
    P('amount', 'Amplitude', 0, 100, 1, 15), P('frequency', 'Frequency', 0.5, 15, 0.1, 3),
    P('speed', 'Speed', 0, 3, 0.01, 0.6), MIXP,
  ], `uniform float u_p_amount,u_p_frequency,u_p_speed,u_p_mix;
void main(){ vec2 q=v_uv*u_p_frequency; float t=u_time*u_p_speed;
vec2 d=vec2(sin(q.y*6.28318+t)*0.5+fbm(q+t*0.3)-0.5, sin(q.x*6.28318+t*0.8)*0.5+fbm(q.yx-t*0.2)-0.5);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,v_uv+d*(u_p_amount/250.0)).rgb; ` + OUTM + ` }`),
  X('sx_warp_pulse', 'S_WarpPulse', 'distortion',
    'S_WarpPulse: anillos de refracción que se expanden desde un centro, con desvanecimiento.', [
    ...CTR, P('speed', 'Pulse Speed', 0.1, 5, 0.01, 1.2), P('width', 'Ring Width', 0.005, 0.3, 0.005, 0.08),
    P('amount', 'Amplitude', 0, 100, 1, 30), MIXP,
  ], `uniform float u_p_cx,u_p_cy,u_p_speed,u_p_width,u_p_amount,u_p_mix;
void main(){ vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(u_res.x/u_res.y,1.0); float r=length(q);
float ring=fract(u_time*u_p_speed);
float g=exp(-pow((r-ring)/max(u_p_width,0.005),2.0));
vec2 dir=r>1e-4?q/r:vec2(0.0);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,v_uv+dir*g*(u_p_amount/100.0)*exp(-ring*3.0)).rgb; ` + OUTM + ` }`),
  X('sx_warp_slitscan', 'S_SlitScan', 'distortion',
    'S_SlitScan: estira el contenido de cada banda vertical distinto — el clásico look slit-scan de videoclips.', [
    P('amount', 'Stretch', 0, 4, 0.05, 1.2), P('bands', 'Bands', 2, 60, 1, 12),
    P('speed', 'Speed', 0, 3, 0.01, 0.5), MIXP,
  ], `uniform float u_p_amount,u_p_bands,u_p_speed,u_p_mix;
void main(){ float h=1.0/max(u_p_bands,2.0); float row=floor(v_uv.y/h); float f=fract(v_uv.y/h);
float t=u_time*u_p_speed; float ph=fract(row*0.61803+t*0.2);
float str=1.0+u_p_amount*(0.5+0.5*sin(ph*6.28318+t))*0.5;
float y=(row+pow(f,str))*h;
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,vec2(v_uv.x,y)).rgb; ` + OUTM + ` }`),
  X('sx_liquify_pull', 'BCC Liquify Pull', 'distortion',
    'BCC Liquify (Pull): atrae el contenido hacia un centro con fuerza y radio ajustables — licuado puntual.', [
    ...CTR, P('radius', 'Radius', 0.05, 1.5, 0.01, 0.4), P('strength', 'Strength', -1, 1, 0.01, 0.5), MIXP,
  ], `uniform float u_p_cx,u_p_cy,u_p_radius,u_p_strength,u_p_mix;
void main(){ vec2 q=(v_uv-vec2(u_p_cx,u_p_cy))*vec2(u_res.x/u_res.y,1.0); float r=length(q);
float m=smoothstep(u_p_radius,0.0,r);
vec2 uv=v_uv+(vec2(u_p_cx,u_p_cy)-v_uv)*m*u_p_strength;
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,uv).rgb; ` + OUTM + ` }`),
  X('sx_warp_tears', 'S_Tears', 'distortion',
    'S_Tears: desgarros horizontales aleatorios que cambian en el tiempo — distorsión de señal.', [
    P('amount', 'Tear Shift', 0, 100, 1, 25), P('rows', 'Tear Bands', 4, 60, 1, 14),
    P('speed', 'Change Speed', 0, 20, 0.5, 6), P('threshold', 'Tear Density', 0, 1, 0.01, 0.7),
    P('seed', 'Seed', 0, 100, 1, 0), MIXP,
  ], `uniform float u_p_amount,u_p_rows,u_p_speed,u_p_threshold,u_p_seed,u_p_mix;
void main(){ float t=floor(u_time*u_p_speed); float h=1.0/max(u_p_rows,2.0); float row=floor(v_uv.y/h);
float r1=h21(vec2(row,u_p_seed*13.7+t)); float r2=h21(vec2(row+7.1,u_p_seed*5.3+t));
float off=(r1>1.0-u_p_threshold)?(r2-0.5)*2.0*(u_p_amount/100.0):0.0;
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,vec2(v_uv.x+off,v_uv.y)).rgb; ` + OUTM + ` }`),
  X('sx_warp_mirror4', 'S_Mirror Warp', 'distortion',
    'S_Mirror Warp: mezcla la imagen con su reflejo por mitades (espejo suave, no duro).', [
    P('amount', 'Blend', 0, 1, 0.01, 1),
    P('mode', 'Axis', 0, 2, 1, 0, ['Quad', 'Horizontal', 'Vertical']), MIXP,
  ], `uniform float u_p_amount,u_p_mode,u_p_mix;
void main(){ vec2 m4=abs(v_uv*2.0-1.0);
vec2 q;
if(u_p_mode<0.5) q=vec2(m4.x,m4.y)*0.5;
else if(u_p_mode<1.5) q=vec2(v_uv.x,m4.y*0.5);
else q=vec2(m4.x*0.5,v_uv.y);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,mix(v_uv,q,u_p_amount)).rgb; ` + OUTM + ` }`),
  X('sx_warp_breathe', 'S_Breathe', 'distortion',
    'S_Breathe: respiración continua del encuadre — zoom senoidal lento ideal para loops.', [
    P('amount', 'Depth', 0, 1, 0.01, 0.06), P('rate', 'Rate (Hz)', 0.05, 5, 0.05, 0.3), MIXP,
  ], `uniform float u_p_amount,u_p_rate,u_p_mix;
void main(){ float s=1.0+sin(u_time*u_p_rate*6.28318)*u_p_amount*0.5;
vec2 uv=vec2(0.5)+(v_uv-vec2(0.5))/max(s,0.05);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,uv).rgb; ` + OUTM + ` }`),
  X('sx_warp_jitter', 'S_Jitter', 'distortion',
    'S_Jitter: micro-sacudidas cuantizadas por tiempo — vibrating handheld sintético con semilla.', [
    P('amount', 'Jitter (px %)', 0, 100, 1, 8), P('rate', 'Rate (Hz)', 1, 60, 1, 12),
    P('seed', 'Seed', 0, 100, 1, 0), MIXP,
  ], `uniform float u_p_amount,u_p_rate,u_p_seed,u_p_mix;
void main(){ float t=floor(u_time*u_p_rate);
float x=(h21(vec2(t,u_p_seed))-0.5)*2.0*(u_p_amount/100.0);
float y=(h21(vec2(t,u_p_seed+3.3))-0.5)*2.0*(u_p_amount/100.0);
vec4 o=T(u_orig,v_uv);
vec3 c=T(u_orig,v_uv+vec2(x,y)).rgb; ` + OUTM + ` }`),
]

export const PREMIUM_FX = [...PREMIUM_A, ...PREMIUM_B]
