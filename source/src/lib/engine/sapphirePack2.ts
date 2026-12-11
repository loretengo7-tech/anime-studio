/**
 * ANIME STUDIO — "Sapphire & BCC FX" pack (part B): color, keys, generate,
 * stylize, time and premium wipes. Part A (lighting / blur / distort) is in
 * sapphirePack.ts. Original GLSL, no third-party code.
 */
import { P, CTR, MIXP, SH, blur2, X, OUTM, type SxEffect, type SxPass } from './sfxShared'

const BLEND3 = ['Add', 'Screen', 'Normal']

export const PREMIUM_B: SxEffect[] = [
  // ================================================================ Color
  X('sx_levels_pro', 'S_Levels', 'color',
    'S_Levels: niveles completos por luminancia — negro/blanco de entrada, gamma y rango de salida.', [
    P('inBlack', 'In Black', 0, 0.5, 0.005, 0), P('inWhite', 'In White', 0.5, 1, 0.005, 1),
    P('gamma', 'Gamma', 0.1, 3, 0.01, 1), P('outBlack', 'Out Black', 0, 0.3, 0.005, 0),
    P('outWhite', 'Out White', 0.7, 1, 0.005, 1), MIXP,
  ], `uniform float u_p_inBlack,u_p_inWhite,u_p_gamma,u_p_outBlack,u_p_outWhite,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
vec3 c=clamp((o.rgb-u_p_inBlack)/max(0.001,u_p_inWhite-u_p_inBlack),0.0,1.0);
c=pow(c,vec3(1.0/max(0.01,u_p_gamma)));
c=clamp(c*(u_p_outWhite-u_p_outBlack)+u_p_outBlack,0.0,1.0); ` + OUTM + ` }`),
  X('sx_curves_filmic', 'S_Curves Filmic', 'color',
    'S_Curves: contraste en S suave con pivote, más control de sombras y luces por separado.', [
    P('contrast', 'Contrast', -1, 1, 0.01, 0.2), P('pivot', 'Pivot', 0.2, 0.8, 0.01, 0.45),
    P('shadow', 'Shadows Lift', -0.5, 0.5, 0.01, 0), P('high', 'Highlights', -0.5, 0.5, 0.01, 0), MIXP,
  ], `uniform float u_p_contrast,u_p_pivot,u_p_shadow,u_p_high,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec3 c=o.rgb;
c=c+u_p_contrast*(c-vec3(u_p_pivot))*(1.0-abs(c-vec3(u_p_pivot))*1.4);
c+=vec3(u_p_shadow)*0.4*(1.0-smoothstep(0.0,0.5,c));
c+=vec3(u_p_high)*0.4*smoothstep(0.5,1.0,c); ` + OUTM + ` }`),
  X('sx_vibrance_pro', 'S_Vibrance', 'color',
    'S_Vibrance: sube la saturación solo donde falta color — no quema lo que ya es intenso.', [
    P('amount', 'Vibrance', -1, 1, 0.01, 0.3), MIXP,
  ], `uniform float u_p_amount,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb);
float s=max(max(o.r,o.g),o.b)-min(min(o.r,o.g),o.b);
vec3 c=mix(vec3(l),o.rgb,1.0+u_p_amount*(1.0-s)); ` + OUTM + ` }`),
  X('sx_bleach_bypass', 'S_Bleach Bypass', 'color',
    'S_Bleach Bypass: look de revelado saturado parcialmente — contraste duro plateado de cine.', [
    P('amount', 'Amount', 0, 1, 0.01, 0.8), MIXP,
  ], `uniform float u_p_amount,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb); vec3 g=vec3(l);
vec3 over=mix(2.0*g*o.rgb, 1.0-2.0*(1.0-g)*(1.0-o.rgb), step(0.5, o.rgb));
vec3 c=mix(o.rgb,mix(over,o.rgb,0.25),u_p_amount); ` + OUTM + ` }`),
  X('sx_cross_process', 'S_CrossProcess', 'color',
    'S_CrossProcess: revelado cruzado — curvas por canal que desplazan el color tipo química de película.', [
    P('amount', 'Strength', 0, 1, 0.01, 0.7), MIXP,
  ], `uniform float u_p_amount,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec3 x=o.rgb;
x.r=pow(x.r,0.85)+0.05; x.g=x.g*1.02; x.b=pow(x.b,1.25)+0.06;
vec3 c=mix(o.rgb,clamp(x,0.0,1.0),u_p_amount); ` + OUTM + ` }`),
  X('sx_white_balance', 'S_WhiteBalance', 'color',
    'S_WhiteBalance: temperatura (azul/naranja) y matiz (verde/magenta) estilo cámara.', [
    P('temp', 'Temperature', -1, 1, 0.01, 0), P('tint', 'Tint', -1, 1, 0.01, 0), MIXP,
  ], `uniform float u_p_temp,u_p_tint,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
vec3 c=o.rgb*vec3(1.0+u_p_temp*0.35,1.0-u_p_tint*0.3,1.0-u_p_temp*0.35); ` + OUTM + ` }`),
  X('sx_channel_swap', 'S_ChannelSwap', 'color',
    'S_ChannelSwap: reordena los canales RGB — 6 combinaciones para looks psicodélicos rápidos.', [
    P('mode', 'Swizzle', 0, 5, 1, 0, ['RGB', 'RBG', 'GBR', 'BRG', 'GRB', 'BGR']), MIXP,
  ], `uniform float u_p_mode,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float r=o.r,g=o.g,b=o.b; vec3 c;
if(u_p_mode<0.5) c=vec3(r,g,b);
else if(u_p_mode<1.5) c=vec3(r,b,g);
else if(u_p_mode<2.5) c=vec3(g,b,r);
else if(u_p_mode<3.5) c=vec3(b,r,g);
else if(u_p_mode<4.5) c=vec3(g,r,b);
else c=vec3(b,g,r); ` + OUTM + ` }`),
  X('sx_thermal_cam', 'S_Thermal', 'color',
    'S_Thermal: cámara térmica — el brillo se convierte en paleta de calor (negro→violeta→rojo→blanco).', [
    P('amount', 'Amount', 0, 1, 0.01, 1), MIXP,
  ], `uniform float u_p_amount,u_p_mix;
vec3 thermal(float l){ vec3 c=mix(vec3(0.0,0.0,0.15),vec3(0.55,0.0,0.35),smoothstep(0.0,0.35,l));
c=mix(c,vec3(0.95,0.35,0.05),smoothstep(0.35,0.65,l));
c=mix(c,vec3(1.0,0.9,0.3),smoothstep(0.65,0.88,l));
c=mix(c,vec3(1.0),smoothstep(0.88,1.0,l)); return c; }
void main(){ vec4 o=T(u_orig,v_uv); vec3 c=thermal(luma(o.rgb)); ` + OUTM + ` }`),
  X('sx_infrared_look', 'S_Infrared', 'color',
    'S_Infrared: look de infrarrojo — vegetación blanca/rojiza, cielo oscuro y glow alto.', [
    P('amount', 'Amount', 0, 1, 0.01, 0.8), P('glow', 'IR Glow', 0, 2, 0.01, 0.8), MIXP,
  ], `uniform float u_p_amount,u_p_glow,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
vec3 c=vec3(o.g,o.r*0.6,o.b*0.5);
c+=vec3(0.5,0.1,0.0)*smoothstep(0.4,0.9,luma(o.rgb))*u_p_glow; ` + OUTM + ` }`),
  X('sx_teal_orange', 'S_Teal & Orange Pro', 'color',
    'S_Teal & Orange: grade de dos tiras premium — sombras teal, luces naranjas, con balance y vibrancia.', [
    P('amount', 'Strength', 0, 1, 0.01, 0.6), P('balance', 'Balance', -1, 1, 0.01, 0),
    P('sat', 'Vibrance', 0, 1, 0.01, 0.3), MIXP,
  ], `uniform float u_p_amount,u_p_balance,u_p_sat,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb);
float m=smoothstep(0.5-u_p_balance*0.4,0.5+u_p_balance*0.4,l);
vec3 c=o.rgb;
c+=(1.0-m)*vec3(0.0,0.22,0.30)*u_p_amount*(1.0-l)*1.6;
c+=m*vec3(0.38,0.16,0.0)*u_p_amount*l*1.3;
float s=max(max(c.r,c.g),c.b)-min(min(c.r,c.g),c.b);
c=mix(vec3(luma(c)),c,1.0+u_p_sat*0.6); ` + OUTM + ` }`),
  X('sx_cine_contrast', 'S_CineContrast', 'color',
    'S_CineContrast: contraste fílmico con hombro suave y pedal controlado — no corta nada.', [
    P('amount', 'Contrast', -1, 1, 0.01, 0.25), P('shoulder', 'Shoulder', 0, 1, 0.01, 0.5),
    P('toe', 'Toe', 0, 1, 0.01, 0.4), MIXP,
  ], `uniform float u_p_amount,u_p_shoulder,u_p_toe,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec3 c=(o.rgb-vec3(0.42))*(1.0+u_p_amount);
c=mix(c,1.0-exp(-max(c,vec3(0.0))*1.4),u_p_shoulder*0.8);
c=mix(c,c*(0.85+0.15*smoothstep(0.0,0.3,max(c,vec3(0.0))))+vec3(0.015),u_p_toe*0.8); ` + OUTM + ` }`),
  X('sx_film_fade', 'S_FilmFade', 'color',
    'S_FilmFade: negros lavados y luces desaturadas — el look "matte" de película escaneada.', [
    P('amount', 'Fade', 0, 1, 0.01, 0.5), MIXP,
  ], `uniform float u_p_amount,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb);
vec3 c=o.rgb*(1.0-u_p_amount*0.25)+u_p_amount*0.16;
c=mix(c,vec3(l),u_p_amount*0.3*smoothstep(0.5,1.0,l)); ` + OUTM + ` }`),
  X('sx_split_tone_pro', 'S_SplitTone Pro', 'color',
    'S_SplitTone: colorea sombras y luces con tonos independientes y balance.', [
    P('hiHue', 'Highlight Hue', 0, 360, 1, 45), P('hiSat', 'Highlight Sat', 0, 1, 0.01, 0.25),
    P('shHue', 'Shadow Hue', 0, 360, 1, 210), P('shSat', 'Shadow Sat', 0, 1, 0.01, 0.25),
    P('balance', 'Balance', -1, 1, 0.01, 0), MIXP,
  ], `uniform float u_p_hiHue,u_p_hiSat,u_p_shHue,u_p_shSat,u_p_balance,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb);
float m=smoothstep(0.5-u_p_balance*0.4,0.5+u_p_balance*0.4,l);
vec3 hi=hsv2rgb(vec3(u_p_hiHue/360.0,u_p_hiSat,1.0));
vec3 sh=hsv2rgb(vec3(u_p_shHue/360.0,u_p_shSat,1.0));
vec3 c=o.rgb+hi*m*0.25+sh*(1.0-m)*0.25; ` + OUTM + ` }`),
  X('sx_tritone_pro', 'S_Tritone', 'color',
    'S_Tritone: mapa de tres colores (sombras, medios, luces) por tono — duotono de nivel superior.', [
    P('shHue', 'Shadow Hue', 0, 360, 1, 225), P('shSat', 'Shadow Sat', 0, 1, 0.01, 0.6),
    P('miHue', 'Mid Hue', 0, 360, 1, 45), P('miSat', 'Mid Sat', 0, 1, 0.01, 0.55),
    P('hiHue', 'Highlight Hue', 0, 360, 1, 50), P('hiSat', 'Highlight Sat', 0, 1, 0.01, 0.2), MIXP,
  ], `uniform float u_p_shHue,u_p_shSat,u_p_miHue,u_p_miSat,u_p_hiHue,u_p_hiSat,u_p_mix;
vec3 pal(float l){ vec3 sh=hsv2rgb(vec3(u_p_shHue/360.0,u_p_shSat,0.35));
vec3 mi=hsv2rgb(vec3(u_p_miHue/360.0,u_p_miSat,0.72));
vec3 hi=hsv2rgb(vec3(u_p_hiHue/360.0,u_p_hiSat,1.0));
if(l<0.5) return mix(sh,mi,l*2.0);
return mix(mi,hi,(l-0.5)*2.0); }
void main(){ vec4 o=T(u_orig,v_uv); vec3 c=pal(luma(o.rgb)); ` + OUTM + ` }`),
  X('sx_hue_gradient', 'S_HueGradient', 'color',
    'S_HueGradient: rota el tono de la imagen en un gradiente direccional entre dos colores.', [
    P('angle', 'Angle (deg)', 0, 360, 1, 0), P('hueA', 'Hue Start', 0, 360, 1, 0),
    P('hueB', 'Hue End', 0, 360, 1, 120), ...CTR, MIXP,
  ], `uniform float u_p_angle,u_p_hueA,u_p_hueB,u_p_cx,u_p_cy,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
float an=u_p_angle*0.0174533; vec2 d=vec2(cos(an),sin(an));
float t=clamp(dot(v_uv-vec2(u_p_cx,u_p_cy),d)*0.5+0.5,0.0,1.0);
vec3 hsv=rgb2hsv(o.rgb);
hsv.x=fract(hsv.x+mix(u_p_hueA,u_p_hueB,t)/360.0);
vec3 c=hsv2rgb(hsv); ` + OUTM + ` }`),
  X('sx_color_quantize', 'S_ColorQuantize', 'color',
    'S_ColorQuantize: reduce la paleta a N niveles por canal, con dither opcional anti-banding.', [
    P('levels', 'Levels', 2, 16, 1, 5), P('dither', 'Dither', 0, 1, 0.01, 0.3), MIXP,
  ], `uniform float u_p_levels,u_p_dither,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
float n=(h21(gl_FragCoord.xy)-0.5)*u_p_dither*0.25;
vec3 c=floor(o.rgb*u_p_levels+n+0.5)/max(u_p_levels,2.0); ` + OUTM + ` }`),

  // ================================================================ Keys / Matte
  X('sx_luma_key_pro', 'S_LumaKey Pro', 'stylize',
    'S_LumaKey Pro: key por luminancia con softness, invertir y recorte de negros/blancos del matte.', [
    P('threshold', 'Threshold', 0, 1, 0.01, 0.5), P('soft', 'Softness', 0, 0.5, 0.005, 0.08),
    P('invert', 'Invert Key', 0, 1, 1, 0, ['Keep Bright', 'Keep Dark']),
    P('clipBlack', 'Clip Black', 0, 0.5, 0.01, 0), P('clipWhite', 'Clip White', 0, 0.5, 0.01, 0), MIXP,
  ], `uniform float u_p_threshold,u_p_soft,u_p_invert,u_p_clipBlack,u_p_clipWhite,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float l=luma(o.rgb);
float m=smoothstep(u_p_threshold-u_p_soft*0.5,u_p_threshold+u_p_soft*0.5,l);
if(u_p_invert>0.5) m=1.0-m;
m=clamp((m-u_p_clipBlack)/max(0.001,1.0-u_p_clipBlack-u_p_clipWhite),0.0,1.0);
gl_FragColor=vec4(o.rgb,mix(o.a,o.a*m,u_p_mix)); }`),
  X('sx_linear_color_key', 'S_LinearColorKey', 'stylize',
    'S_LinearColorKey: key por color objetivo (tono + saturación) con tolerancia y borde suave.', [
    P('hue', 'Key Hue (deg)', 0, 360, 1, 120), P('sat', 'Key Saturation', 0, 1, 0.01, 0.6),
    P('tol', 'Tolerance', 0, 1, 0.01, 0.25), P('soft', 'Edge Softness', 0, 0.5, 0.005, 0.1),
    P('invert', 'Invert Key', 0, 1, 1, 0), MIXP,
  ], `uniform float u_p_hue,u_p_sat,u_p_tol,u_p_soft,u_p_invert,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec3 hsv=rgb2hsv(o.rgb);
float dh=abs(fract(hsv.x-u_p_hue/360.0+0.5)-0.5)*2.0;
float dist=dh+abs(hsv.y-u_p_sat);
float m=smoothstep(u_p_tol,u_p_tol+max(u_p_soft,0.001),dist);
if(u_p_invert>0.5) m=1.0-m;
gl_FragColor=vec4(o.rgb,mix(o.a,o.a*m,u_p_mix)); }`),
  X('sx_chroma_advanced', 'S_ChromaKey Advanced', 'stylize',
    'S_ChromaKey Advanced: chroma por tono con ganancia, borde suave y supresión de spill integrada.', [
    P('hue', 'Key Hue (deg)', 0, 360, 1, 120), P('gain', 'Screen Gain', 0, 1, 0.005, 0.28),
    P('soft', 'Screen Softness', 0, 0.5, 0.005, 0.1), P('spill', 'Spill Suppression', 0, 1, 0.01, 0.5), MIXP,
  ], `uniform float u_p_hue,u_p_gain,u_p_soft,u_p_spill,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec3 hsv=rgb2hsv(o.rgb);
float dh=abs(fract(hsv.x-u_p_hue/360.0+0.5)-0.5)*2.0;
float keyness=(1.0-smoothstep(u_p_gain,u_p_gain+max(u_p_soft,0.001),dh))*smoothstep(0.04,0.2,hsv.y+hsv.z*0.2);
vec3 c=o.rgb; float mx=max(c.r,c.b);
c.g=mix(c.g,min(c.g,mix(mx,c.g,u_p_spill)),keyness);
gl_FragColor=vec4(c,mix(o.a,o.a*(1.0-keyness),u_p_mix)); }`),
  X('sx_spill_suppress', 'S_SpillSuppress', 'stylize',
    'S_SpillSuppress: neutraliza el derrame verde/azul del chroma sin tocar el resto del sujeto.', [
    P('amount', 'Suppression', 0, 1, 0.01, 0.7), MIXP,
  ], `uniform float u_p_amount,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float mx=max(o.r,o.b);
vec3 c=o.rgb; c.g=min(c.g,mix(c.g,mx,u_p_amount));
gl_FragColor=vec4(mix(o.rgb,c,u_p_mix),o.a); }`),
  {
    def: {
      type: 'sx_matte_choker', name: 'S_MatteChoker', category: 'stylize', heavy: true,
      description: 'S_MatteChoker: abre el matte del layer (cierra huecos) y lo suaviza — arregla bordes de keys.',
      params: [P('choke', 'Choke (px)', 0, 20, 0.5, 3), MIXP],
    },
    passes: [
      { input: 'orig', fs: SH + `void main(){ gl_FragColor=vec4(vec3(T(u_orig,v_uv).a),1.0); }` },
      { fs: SH + `void main(){ vec2 px=1.0/u_res; float v=T(u_tex,v_uv).r; if(u_radius>0.01){ for(int i=-6;i<=6;i++){ v=max(v,T(u_tex,v_uv+u_dir*float(i)*(u_radius/6.0)*px).r); } } gl_FragColor=vec4(vec3(v),1.0); }`, scale: 0.5, dir: [1, 0], radius: p => Math.abs(p.choke ?? 3) },
      { fs: SH + `void main(){ vec2 px=1.0/u_res; float v=T(u_tex,v_uv).r; if(u_radius>0.01){ for(int i=-6;i<=6;i++){ v=max(v,T(u_tex,v_uv+u_dir*float(i)*(u_radius/6.0)*px).r); } } gl_FragColor=vec4(vec3(v),1.0); }`, scale: 0.5, dir: [0, 1], radius: p => Math.abs(p.choke ?? 3) },
      { fs: SH + `void main(){ vec2 px=1.0/u_res; float v=T(u_tex,v_uv).r; if(u_radius>0.01){ for(int i=-6;i<=6;i++){ v=min(v,T(u_tex,v_uv+u_dir*float(i)*(u_radius/6.0)*px).r); } } gl_FragColor=vec4(vec3(v),1.0); }`, scale: 0.5, dir: [1, 0], radius: p => Math.abs(p.choke ?? 3) },
      { fs: SH + `void main(){ vec2 px=1.0/u_res; float v=T(u_tex,v_uv).r; if(u_radius>0.01){ for(int i=-6;i<=6;i++){ v=min(v,T(u_tex,v_uv+u_dir*float(i)*(u_radius/6.0)*px).r); } } gl_FragColor=vec4(vec3(v),1.0); }`, scale: 0.5, dir: [0, 1], radius: p => Math.abs(p.choke ?? 3) },
      { fs: SH + `uniform float u_p_mix; void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res;
float a=(T(u_tex,v_uv).r+T(u_tex,v_uv+vec2(px.x,0.0)).r+T(u_tex,v_uv-vec2(px.x,0.0)).r+T(u_tex,v_uv+vec2(0.0,px.y)).r+T(u_tex,v_uv-vec2(0.0,px.y)).r)*0.2;
gl_FragColor=vec4(o.rgb,mix(o.a,o.a*clamp(a,0.0,1.0),u_p_mix)); }` },
    ],
  } as SxEffect,
  X('sx_edge_feather', 'S_EdgeFeather', 'stylize',
    'S_EdgeFeather: suaviza y recontrasta el borde del alpha del layer en 8 direcciones.', [
    P('lo', 'Feather Low', 0, 1, 0.01, 0.2), P('hi', 'Feather High', 0, 1, 0.01, 0.8), MIXP,
  ], `uniform float u_p_lo,u_p_hi,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; float a=0.0;
for(int i=0;i<8;i++){ float an=float(i)/8.0*6.28318;
a+=T(u_orig,v_uv+vec2(cos(an),sin(an))*px*1.5).a; }
a=smoothstep(u_p_lo,u_p_hi,a/8.0);
gl_FragColor=vec4(o.rgb,mix(o.a,o.a*a,u_p_mix)); }`),
  X('sx_garbage_matte', 'S_GarbageMatte', 'stylize',
    'S_GarbageMatte: recorta el layer a un rectángulo con feather — mata bordes y marcas de rápido.', [
    P('x0', 'Left (%)', 0, 0.5, 0.005, 0), P('x1', 'Right (%)', 0, 0.5, 0.005, 0),
    P('y0', 'Top (%)', 0, 0.5, 0.005, 0), P('y1', 'Bottom (%)', 0, 0.5, 0.005, 0),
    P('feather', 'Feather', 0.005, 0.2, 0.005, 0.05), MIXP,
  ], `uniform float u_p_x0,u_p_x1,u_p_y0,u_p_y1,u_p_feather,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
float m=smoothstep(u_p_x0,u_p_x0+u_p_feather,v_uv.x)*(1.0-smoothstep(1.0-u_p_x1-u_p_feather,1.0-u_p_x1,v_uv.x))
*smoothstep(u_p_y0,u_p_y0+u_p_feather,v_uv.y)*(1.0-smoothstep(1.0-u_p_y1-u_p_feather,1.0-u_p_y1,v_uv.y));
gl_FragColor=vec4(o.rgb,mix(o.a,o.a*m,u_p_mix)); }`),

  // ================================================================ Generate / Simulate
  X('sx_rain_pro', 'BCC Rain Pro', 'generate',
    'BCC Rain Pro: lluvia en dos capas con ángulo, velocidad y tamaño de gota; se suma a tu video.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.7), P('angle', 'Angle (deg)', 0, 360, 1, 15),
    P('speed', 'Speed', 0, 3, 0.01, 1), P('size', 'Drop Size', 0.2, 2, 0.05, 1),
    P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_angle,u_p_speed,u_p_size,u_p_blend,u_p_seed;
float rain(vec2 uv, float n, float sp, float sc){ vec2 asp=vec2(u_res.x/u_res.y,1.0); vec2 q=uv*asp;
float col=floor(q.x*n); float fx=fract(q.x*n);
float sd=h21(vec2(col,u_p_seed+sc*31.7));
float y=fract(q.y*(2.0+sd*3.0)-u_time*sp*(0.6+sd*0.8));
float drop=smoothstep(u_p_size*0.015+0.01,0.0,abs(fx-0.5))*smoothstep(0.22,0.0,abs(y-0.5));
return drop*(0.4+0.6*h21(vec2(col*1.7,sc+u_p_seed))); }
void main(){ vec4 o=T(u_orig,v_uv);
vec2 uv=rot2(v_uv-vec2(0.5),u_p_angle*0.0174533)+vec2(0.5);
float r=rain(uv,30.0,1.0,0.0)*0.6+rain(uv*1.6+vec2(0.37),45.0,1.4,1.0)*0.4;
vec3 g=vec3(0.75,0.82,0.95)*r*u_p_intensity*1.6;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(r*u_p_intensity*2.0,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
  X('sx_snow_pro', 'BCC Snow Pro', 'generate',
    'BCC Snow Pro: nieve en tres capas de profundidad con vaivén, tamaño y mezcla ajustables.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.8), P('speed', 'Speed', 0, 3, 0.01, 0.7),
    P('size', 'Flake Size', 0.3, 3, 0.05, 1), P('wobble', 'Wobble', 0, 2, 0.05, 1),
    P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_speed,u_p_size,u_p_wobble,u_p_blend,u_p_seed;
float flakes(vec2 uv, float n, float sc){ vec2 asp=vec2(u_res.x/u_res.y,1.0); vec2 q=uv*asp*n;
float t=u_time*u_p_speed*(0.5+sc*0.5);
q.y+=t; q.x+=sin((q.y+t*0.7)*1.7+sc*3.0)*u_p_wobble*0.25;
vec2 id=floor(q), f=fract(q)-0.5;
float sd=h21(id+u_p_seed+sc*7.3);
vec2 cc=vec2(h21(id+1.1),h21(id+2.3))*0.6-0.3;
float d=length(f-cc);
float r=(0.04+0.10*h21(id+3.7))*u_p_size*(0.6+sc*0.5);
return smoothstep(r,0.0,d)*(0.5+0.5*sd); }
void main(){ vec4 o=T(u_orig,v_uv);
float s=flakes(v_uv,6.0,0.0)*0.5+flakes(v_uv,10.0,1.0)*0.35+flakes(v_uv,16.0,2.0)*0.25;
vec3 g=vec3(0.95,0.97,1.0)*s*u_p_intensity*1.8;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(s*u_p_intensity*2.0,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
  X('sx_bubbles_pro', 'CC Bubbles Pro', 'generate',
    'CC Bubbles: burbujas que suben con borde brillante, reflejo y vaivén — dos capas de profundidad.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.8), P('speed', 'Rise Speed', 0, 3, 0.01, 0.6),
    P('size', 'Bubble Size', 0.3, 3, 0.05, 1), P('wobble', 'Wobble', 0, 2, 0.05, 1),
    P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_speed,u_p_size,u_p_wobble,u_p_blend,u_p_seed;
float bubbles(vec2 uv, float n, float sc){ vec2 asp=vec2(u_res.x/u_res.y,1.0); vec2 q=uv*asp*n;
float t=u_time*u_p_speed*(0.4+sc*0.4);
q.y-=t; q.x+=sin((q.y+t)*2.3+sc*3.0)*u_p_wobble*0.15;
vec2 id=floor(q), f=fract(q)-0.5;
float sd=h21(id+u_p_seed*2.9+sc*11.1);
vec2 cc=vec2(h21(id+1.7),h21(id+4.3))*0.5-0.25;
float d=length(f-cc);
float r=(0.10+0.22*h21(id+6.1))*u_p_size;
float ring=smoothstep(0.05*u_p_size+0.01,0.0,abs(d-r));
float hi=smoothstep(0.035,0.0,length(f-(cc-vec2(0.08,0.08))));
return (ring*0.8+hi)*(0.35+0.65*sd); }
void main(){ vec4 o=T(u_orig,v_uv);
float s=bubbles(v_uv,5.0,0.0)*0.6+bubbles(v_uv,9.0,1.0)*0.4;
vec3 g=vec3(0.8,0.9,1.0)*s*u_p_intensity*1.5;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(s*u_p_intensity*2.0,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
  X('sx_sparks_rise', 'BCC Sparks', 'generate',
    'BCC Sparks: chispas/brasas que suben parpadeando, con tono cálido ajustable.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.8), P('speed', 'Speed', 0, 3, 0.01, 0.7),
    P('size', 'Spark Size', 0.3, 3, 0.05, 1), P('flicker', 'Flicker', 0, 2, 0.05, 1),
    P('hue', 'Hue (deg)', 0, 360, 1, 30), P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_speed,u_p_size,u_p_flicker,u_p_hue,u_p_blend,u_p_seed;
float sparks(vec2 uv, float n, float sc){ vec2 asp=vec2(u_res.x/u_res.y,1.0); vec2 q=uv*asp*n;
float t=u_time*u_p_speed*(0.5+sc*0.5);
q.y-=t; q.x+=sin((q.y+t)*1.9+sc*5.0)*0.1;
vec2 id=floor(q), f=fract(q)-0.5;
float sd=h21(id+u_p_seed*3.3+sc*13.7);
vec2 cc=vec2(h21(id+1.9),h21(id+5.3))*0.6-0.3;
float d=length(f-cc);
float r=(0.03+0.06*sd)*u_p_size;
float fl=0.5+0.5*sin(u_time*(4.0+u_p_flicker*8.0)+sd*40.0);
return smoothstep(r,0.0,d)*fl; }
void main(){ vec4 o=T(u_orig,v_uv);
float s=sparks(v_uv,14.0,0.0)*0.6+sparks(v_uv,22.0,1.0)*0.4;
vec3 g=hsv2rgb(vec3(u_p_hue/360.0,0.75,1.0))*s*u_p_intensity*1.8;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(s*u_p_intensity*2.0,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
  X('sx_dust_motes', 'S_DustMotes', 'generate',
    'S_DustMotes: polvo flotando en un haz de luz con parpadeo — profundidad instantánea.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.6), P('speed', 'Drift Speed', 0, 2, 0.01, 0.4),
    P('size', 'Mote Size', 0.3, 3, 0.05, 1), P('beam', 'Beam Mask', 0, 1, 0.01, 0.6),
    P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_speed,u_p_size,u_p_beam,u_p_blend,u_p_seed;
float motes(vec2 uv, float n, float sc){ vec2 asp=vec2(u_res.x/u_res.y,1.0); vec2 q=uv*asp*n;
q+=vec2(u_time*u_p_speed*0.05,-u_time*u_p_speed*0.03);
vec2 id=floor(q), f=fract(q)-0.5;
vec2 cc=vec2(h21(id+1.3),h21(id+5.1))*0.6-0.3;
float d=length(f-cc);
float r=(0.02+0.05*h21(id+2.9))*u_p_size;
float tw=0.5+0.5*sin(u_time*(1.0+h21(id+7.7)*3.0));
return smoothstep(r,0.0,d)*tw; }
void main(){ vec4 o=T(u_orig,v_uv);
float s=motes(v_uv,10.0,0.0)*0.5+motes(v_uv,16.0,1.0)*0.5;
vec2 q=(v_uv-vec2(0.5))*vec2(u_res.x/u_res.y,1.0);
float beam=u_p_beam>0.001?1.0-smoothstep(0.2,0.9,length(q)/max(u_p_beam,0.05)):1.0;
s*=beam;
vec3 g=vec3(1.0,0.97,0.9)*s*u_p_intensity*1.4;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(s*u_p_intensity*2.0,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
  X('sx_fireflies_glow', 'S_Fireflies', 'generate',
    'S_Fireflies: luciérnagas con brillo pulsante que deambulan lentamente por el cuadro.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.8), P('speed', 'Wander Speed', 0, 2, 0.01, 0.5),
    P('size', 'Glow Size', 0.3, 3, 0.05, 1), P('hue', 'Hue (deg)', 0, 360, 1, 90),
    P('pulse', 'Pulse Rate', 0.1, 8, 0.1, 2), P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_speed,u_p_size,u_p_hue,u_p_pulse,u_p_blend,u_p_seed;
float flies(vec2 uv, float n, float sc){ vec2 q=uv*vec2(u_res.x/u_res.y,1.0)*n;
float t=u_time*u_p_speed*0.3;
vec2 id=floor(q), f=fract(q)-0.5;
vec2 cc=vec2(h21(id+u_p_seed*1.7),h21(id+3.9))*0.6-0.3;
cc+=vec2(sin(t*1.3+h21(id)*6.28318),cos(t*1.1+h21(id+2.2)*6.28318))*0.15;
float d=length(f-cc);
float pl=0.4+0.6*pow(0.5+0.5*sin(t*u_p_pulse+h21(id+8.8)*6.28318),3.0);
float r=(0.03+0.04*h21(id+4.4))*u_p_size;
return smoothstep(r,0.0,d)*pl; }
void main(){ vec4 o=T(u_orig,v_uv);
float s=flies(v_uv,5.0,0.0)*0.6+flies(v_uv,9.0,1.0)*0.4;
vec3 g=hsv2rgb(vec3(u_p_hue/360.0,0.65,1.0))*s*u_p_intensity*2.0;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(s*u_p_intensity*2.0,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
  X('sx_smoke_drift', 'S_SmokeDrift', 'generate',
    'S_SmokeDrift: humo/niebla con ruido fractal animado, cobertura y tono ajustables.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.6), P('speed', 'Drift Speed', 0, 2, 0.01, 0.4),
    P('frequency', 'Scale', 0.5, 12, 0.1, 3), P('coverage', 'Coverage', 0, 1, 0.01, 0.5),
    P('hue', 'Hue (deg)', 0, 360, 1, 210), P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_speed,u_p_frequency,u_p_coverage,u_p_hue,u_p_blend,u_p_seed;
void main(){ vec4 o=T(u_orig,v_uv);
vec2 q=v_uv*vec2(u_res.x/u_res.y,1.0)*u_p_frequency+u_p_seed*0.7;
float t=u_time*u_p_speed;
float n=fbm(q+vec2(t*0.15,-t*0.05)+fbm(q*0.5+t*0.08)*1.2);
float m=smoothstep(1.0-u_p_coverage,1.0-u_p_coverage+0.3,n);
vec3 g=hsv2rgb(vec3(u_p_hue/360.0,0.25,1.0))*m*u_p_intensity;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(m*u_p_intensity,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`, true),
  X('sx_clouds_pro', 'S_Clouds Pro', 'generate',
    'S_Clouds Pro: nubes volumétricas de ruido en pantalla, se mezclan en screen sobre tu video.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.7), P('speed', 'Speed', 0, 2, 0.01, 0.5),
    P('frequency', 'Scale', 0.5, 12, 0.1, 2.5), P('coverage', 'Coverage', 0, 1, 0.01, 0.45),
    P('hue', 'Hue (deg)', 0, 360, 1, 210), P('sat', 'Saturation', 0, 1, 0.01, 0.15), MIXP,
  ], `uniform float u_p_intensity,u_p_speed,u_p_frequency,u_p_coverage,u_p_hue,u_p_sat,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
vec2 q=v_uv*vec2(u_res.x/u_res.y,1.0)*u_p_frequency;
float t=u_time*u_p_speed*0.1;
float n=fbm(q+vec2(t,-t*0.4)+fbm(q*2.0-t)*0.6);
float m=smoothstep(1.0-u_p_coverage,1.15-u_p_coverage,n);
vec3 g=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0))*m*u_p_intensity;
vec3 c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0)); ` + OUTM + ` }`, true),
  X('sx_shooting_stars', 'S_ShootingStars', 'generate',
    'S_ShootingStars: estrellas fugaces que cruzan el cuadro cada cierto periodo, con estela.', [
    P('intensity', 'Intensity', 0, 2, 0.01, 0.9), P('period', 'Period (s)', 0.5, 20, 0.1, 4),
    P('angle', 'Angle (deg)', 0, 360, 1, 35), P('size', 'Streak Width', 0.2, 2, 0.05, 0.8),
    P('blend', 'Blend', 0, 2, 1, 0, BLEND3), P('seed', 'Seed', 0, 100, 1, 0),
  ], `uniform float u_p_intensity,u_p_period,u_p_angle,u_p_size,u_p_blend,u_p_seed;
void main(){ vec4 o=T(u_orig,v_uv);
float an=u_p_angle*0.0174533; vec2 d=vec2(cos(an),sin(an));
float ph=fract(u_time/max(u_p_period,0.5)+u_p_seed*0.618);
float active=step(0.18,ph)*step(ph,0.9);
float pr=(ph-0.18)/0.72;
vec2 q=(v_uv-vec2(0.5))*vec2(u_res.x/u_res.y,1.0);
float proj=dot(q,d);
float perp=abs(dot(q,vec2(-d.y,d.x)));
float head=mix(-1.0,1.2,pr);
float s=clamp(1.0-(head-proj)*0.7,0.0,1.0)*smoothstep(0.9,0.0,perp/max(u_p_size,0.05)*0.06)*active*step(head-proj,0.05);
vec3 g=vec3(0.9,0.95,1.0)*s*u_p_intensity*1.8;
vec3 c;
if(u_p_blend<0.5) c=o.rgb+g;
else if(u_p_blend<1.5) c=1.0-(1.0-o.rgb)*(1.0-clamp(g,0.0,1.0));
else c=mix(o.rgb,g,clamp(s*u_p_intensity*2.0,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),

  // ================================================================ Stylize
  X('sx_watercolor_pro', 'S_Watercolor', 'stylize',     'S_Watercolor: acuarela — colores posterizados, bordes que se oscurecen, grano de papel y manchas.', [
    P('levels', 'Color Levels', 2, 12, 1, 5), P('edge', 'Edge Darken', 0, 1, 0.01, 0.5),
    P('paper', 'Paper Grain', 0, 1, 0.01, 0.5), P('blotch', 'Blotches', 0, 1, 0.01, 0.5), MIXP,
  ], `uniform float u_p_levels,u_p_edge,u_p_paper,u_p_blotch,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res;
vec3 c=floor(o.rgb*u_p_levels+0.5)/max(u_p_levels,2.0);
float l0=luma(o.rgb);
float lx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb);
float ly=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb);
float ed=(abs(lx-l0)+abs(ly-l0))*4.0;
c*=1.0-clamp(ed*u_p_edge,0.0,0.6);
float pap=fbm(v_uv*90.0);
c+=(pap-0.5)*u_p_paper*0.15;
float bl=smoothstep(0.4,0.7,fbm(v_uv*9.0+3.7));
c=mix(c,c*1.12+vec3(0.03),bl*u_p_blotch); ` + OUTM + ` }`, true),
  X('sx_charcoal_pro', 'BCC Charcoal Sketch', 'stylize',
    'BCC Charcoal: carboncillo — bordes oscuros, grano de papel y opción de invertir a tiza blanca.', [
    P('edge', 'Edge Strength', 0, 1, 0.01, 0.6), P('grain', 'Grain', 0, 1, 0.01, 0.5),
    P('invert', 'Invert', 0, 1, 1, 0), MIXP,
  ], `uniform float u_p_edge,u_p_grain,u_p_invert,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; float l0=luma(o.rgb);
float lx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb);
float ly=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb);
float ed=clamp((abs(lx-l0)+abs(ly-l0))*6.0*u_p_edge,0.0,1.0);
float g=h21(floor(v_uv*u_res*0.5));
vec3 c=vec3(clamp(l0*0.7+(1.0-ed)*0.12+(g-0.5)*u_p_grain*0.3,0.0,1.0));
c=mix(c,1.0-c,step(0.5,u_p_invert)); ` + OUTM + ` }`),
  X('sx_comic_ink', 'BCC Comic Ink', 'stylize',
    'BCC Comic: tinta de cómic — posterizado + contorno negro + trama de puntos en las sombras.', [
    P('levels', 'Color Levels', 2, 8, 1, 4), P('edge', 'Ink Edges', 0, 1, 0.01, 0.6),
    P('halftone', 'Shadow Halftone', 0, 1, 0.01, 0.5), MIXP,
  ], `uniform float u_p_levels,u_p_edge,u_p_halftone,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res; float l0=luma(o.rgb);
float lx=luma(T(u_orig,v_uv+vec2(px.x,0.0)).rgb);
float ly=luma(T(u_orig,v_uv+vec2(0.0,px.y)).rgb);
vec3 c=floor(o.rgb*u_p_levels+0.5)/max(u_p_levels,2.0);
float ink=smoothstep(u_p_edge*0.12,u_p_edge*0.12+0.05,abs(lx-l0)+abs(ly-l0));
vec2 g=v_uv*u_res.x/7.0;
float d=length(fract(g)-0.5);
float dotR=(1.0-l0)*0.42;
float ht=l0<0.55?smoothstep(dotR,dotR-0.07,d)*u_p_halftone:0.0;
c=mix(c,vec3(0.05),ht*0.8);
c=mix(c,vec3(0.02),clamp(ink,0.0,1.0)); ` + OUTM + ` }`),
  X('sx_emboss_pro', 'S_Emboss', 'stylize',
    'S_Emboss: relieve direccional con profundidad y sesgo, con opción de conservar el color.', [
    P('angle', 'Light Angle (deg)', 0, 360, 1, 135), P('depth', 'Depth', 0, 3, 0.05, 1),
    P('bias', 'Bias', 0, 1, 0.01, 0.5), P('colorize', 'Keep Color', 0, 1, 0.01, 0), MIXP,
  ], `uniform float u_p_angle,u_p_depth,u_p_bias,u_p_colorize,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 px=1.0/u_res;
float an=u_p_angle*0.0174533; vec2 d=vec2(cos(an),sin(an));
float lx=luma(T(u_orig,v_uv+d*px*1.5).rgb);
float ly=luma(T(u_orig,v_uv-d*px*1.5).rgb);
vec3 c=vec3(clamp((lx-ly)*u_p_depth*4.0+u_p_bias,0.0,1.0));
c=mix(c,c*o.rgb*1.8,u_p_colorize); ` + OUTM + ` }`),
  X('sx_newsprint', 'S_Newsprint', 'stylize',
    'S_Newsprint: trama de puntos por canal en ángulos distintos — periódico impreso real.', [
    P('pitch', 'Dot Pitch (px)', 2, 20, 0.5, 6), P('angle', 'Base Angle (deg)', 0, 360, 1, 15),
    P('amount', 'Amount', 0, 1, 0.01, 1), MIXP,
  ], `uniform float u_p_pitch,u_p_angle,u_p_amount,u_p_mix;
float screen(float v, vec2 uv, float an, float pitch){ vec2 q=rot2(uv*vec2(u_res.x/u_res.y,1.0),an);
vec2 g=fract(q/pitch)-0.5;
float dotR=sqrt(max(v,0.0))*0.62*pitch;
float d=length(g)*pitch;
return smoothstep(dotR,dotR-0.9,d)*0.85+0.15; }
void main(){ vec4 o=T(u_orig,v_uv);
float an=u_p_angle*0.0174533;
float cr=screen(o.r,v_uv,an,u_p_pitch);
float cg=screen(o.g,v_uv,an+0.44,u_p_pitch);
float cb=screen(o.b,v_uv,an+1.31,u_p_pitch);
vec3 c=mix(o.rgb,vec3(cr,cg,cb),u_p_amount); ` + OUTM + ` }`),
  X('sx_pointillize_pro', 'S_Pointillize', 'stylize',
    'S_Pointillize: mosaico de puntos voronoi que toman el color del centro de cada celda.', [
    P('size', 'Dot Size', 1, 40, 0.5, 8), P('gap', 'Dot Gap', 0, 0.9, 0.01, 0.25),
    P('bg', 'Background', 0, 1, 1, 0, ['Original', 'Black']), P('seed', 'Seed', 0, 100, 1, 0), MIXP,
  ], `uniform float u_p_size,u_p_gap,u_p_bg,u_p_seed,u_p_mix;
float vor(vec2 p, out vec2 fid){ vec2 i=floor(p); float d=9.0; fid=vec2(0.0);
for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 g=vec2(float(x),float(y));
vec2 o2=vec2(h21(i+g+u_p_seed*0.11),h21(i+g+3.7+u_p_seed*0.11));
float dd=length(g+o2-fract(p));
if(dd<d){ d=dd; fid=i+g+o2; } }
return d; }
void main(){ vec4 o=T(u_orig,v_uv); vec2 asp=vec2(u_res.x/u_res.y,1.0);
float sc=40.0/max(u_p_size,1.0);
vec2 fid; float d=vor(v_uv*asp*sc,fid);
float dotm=smoothstep(1.0-u_p_gap*0.9,1.0-u_p_gap*0.9-0.18,d);
vec3 s=T(u_orig,fid/sc/asp).rgb;
vec3 bg=u_p_bg<0.5?o.rgb:vec3(0.0);
vec3 c=mix(bg,s,dotm); ` + OUTM + ` }`),
  X('sx_grain_pro', 'BCC Film Grain Pro', 'stylize',
    'BCC Film Grain Pro: grano con tamaño, grano de color, temporal y refuerzo en sombras.', [
    P('amount', 'Grain Amount', 0, 2, 0.01, 0.5), P('size', 'Grain Size (px)', 0.5, 6, 0.25, 1),
    P('color', 'Color Grain', 0, 1, 0.01, 0.25), P('shadow', 'Shadow Bias', 0, 2, 0.01, 0.8), MIXP,
  ], `uniform float u_p_amount,u_p_size,u_p_color,u_p_shadow,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
vec2 px=floor(v_uv*u_res/max(u_p_size,0.5));
float fr=floor(u_time*24.0)*0.37;
float n=h21(px+fr)-0.5;
float l=luma(o.rgb);
float w=1.0+u_p_shadow*(1.0-l);
vec3 g=vec3(n);
if(u_p_color>0.01) g=vec3(h21(px+1.3+fr)-0.5,h21(px+2.7+fr)-0.5,n);
vec3 c=o.rgb+g*u_p_amount*0.35*w; ` + OUTM + ` }`),
  X('sx_dust_scratches', 'BCC Dust & Scratches', 'stylize',
    'BCC Dust & Scratches: motas de polvo y rayas verticales de película vieja, con densidades.', [
    P('dust', 'Dust Density', 0, 1, 0.01, 0.3), P('scratch', 'Scratch Density', 0, 1, 0.01, 0.2),
    P('speed', 'Change Speed', 0.5, 20, 0.5, 8), P('seed', 'Seed', 0, 100, 1, 0), MIXP,
  ], `uniform float u_p_dust,u_p_scratch,u_p_speed,u_p_seed,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float t=floor(u_time*u_p_speed);
float asp=u_res.x/u_res.y;
vec2 g=v_uv*vec2(asp,1.0)*60.0;
vec2 id=floor(g); float f=length(fract(g)-0.5);
float sd=h21(id+u_p_seed+t*3.7);
float d=sd>1.0-u_p_dust*0.08?smoothstep(0.12,0.0,f)*(0.5+0.5*sd):0.0;
float seg=floor(u_time*u_p_speed*0.5);
float sx=h21(vec2(seg,u_p_seed*9.1))*2.0-0.5;
float wob=sin(v_uv.y*40.0+seg*7.0)*0.004;
float on=h21(vec2(seg+3.3,u_p_seed*4.7))>1.0-u_p_scratch*0.3?1.0:0.0;
float sline=on*smoothstep(0.0016,0.0,abs(v_uv.x*asp-sx+wob));
vec3 c=o.rgb;
c=mix(c,vec3(0.9),clamp(d,0.0,1.0));
c=mix(c,vec3(0.85),clamp(sline,0.0,1.0)*0.7); ` + OUTM + ` }`),
  X('sx_scanlines_pro', 'BCC Scanline Pro', 'stylize',
    'BCC Scanline: líneas de barrido con grosor, brillo y banda de roll animada.', [
    P('spacing', 'Spacing (px)', 2, 20, 0.5, 4), P('thickness', 'Thickness', 0, 1, 0.01, 0.4),
    P('bright', 'Depth', 0, 1, 0.01, 0.5), P('roll', 'Roll Speed', 0, 2, 0.01, 0.2), MIXP,
  ], `uniform float u_p_spacing,u_p_thickness,u_p_bright,u_p_roll,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
float y=v_uv.y*u_res.y/max(u_p_spacing,1.0);
float m=smoothstep(0.5-u_p_thickness*0.5,0.5,abs(fract(y)-0.5));
float roll=0.5+0.5*sin(v_uv.y*6.28318-u_time*u_p_roll*6.28318);
vec3 c=o.rgb*(1.0-u_p_bright*(1.0-m)*0.6)+o.rgb*roll*0.08*u_p_bright; ` + OUTM + ` }`),
  X('sx_led_wall', 'S_LED Wall', 'stylize',
    'S_LED Wall: pantalla de LED — celdas cuantizadas con brillo central y scan animado.', [
    P('pitch', 'LED Pitch (px)', 3, 40, 1, 10), P('bright', 'LED Brightness', 0.5, 2, 0.01, 1.1),
    P('scan', 'Scan Speed', 0, 3, 0.01, 0.5), MIXP,
  ], `uniform float u_p_pitch,u_p_bright,u_p_scan,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 asp=vec2(u_res.x/u_res.y,1.0);
vec2 p=v_uv*asp*u_res.x/max(u_p_pitch,3.0);
vec2 id=floor(p), f=fract(p);
vec3 s=T(u_orig,(id+0.5)*u_p_pitch/u_res.x/asp).rgb;
float d=length(f-vec2(0.5));
float led=smoothstep(0.5,0.25,d);
float scan=0.9+0.1*sin(u_time*u_p_scan*6.28318+id.y*1.7);
vec3 c=s*led*u_p_bright*scan; ` + OUTM + ` }`),
  X('sx_glass_tiles', 'S_GlassTiles', 'stylize',
    'S_GlassTiles: mosaico de vidrio — cada celda refracta con bisel en los bordes.', [
    P('size', 'Tile Size (px)', 8, 120, 1, 32), P('bevel', 'Bevel', 0, 1, 0.01, 0.4),
    P('refract', 'Refraction', 0, 3, 0.05, 1), MIXP,
  ], `uniform float u_p_size,u_p_bevel,u_p_refract,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); vec2 asp=vec2(u_res.x/u_res.y,1.0);
vec2 p=v_uv*asp*u_res.x/max(u_p_size,8.0);
vec2 f=fract(p)-0.5;
float edge=max(abs(f.x),abs(f.y));
float bev=smoothstep(0.5-u_p_bevel*0.5,0.5,edge);
vec2 off=-f*2.0*(0.006+0.02*bev)*u_p_refract/max(1.0,u_p_size*0.06);
vec3 c=T(u_orig,v_uv+off).rgb;
c*=1.0-bev*0.25; c+=bev*0.1; ` + OUTM + ` }`),
  {
    def: {
      type: 'sx_frosted_glass', name: 'S_FrostedGlass', category: 'stylize', heavy: true,
      description: 'S_Frosted Glass: vidrio esmerilado — desenfoque + ruido de difusión + borde iluminado.',
      params: [P('amount', 'Blur (px)', 0, 40, 1, 10), P('noise', 'Diffusion Noise', 0, 1, 0.01, 0.4), P('edge', 'Edge Light', 0, 1, 0.01, 0.4), MIXP],
    },
    passes: [
      ...blur2(0.5, p => p.amount ?? 10),
      { fs: SH + `uniform float u_p_noise,u_p_edge,u_p_mix; void main(){ vec4 o=T(u_orig,v_uv); vec3 b=T(u_tex,v_uv).rgb;
float n=(h21(v_uv*u_res*0.7)-0.5)*u_p_noise*0.14;
float r=length((v_uv-vec2(0.5))*vec2(u_res.x/u_res.y,1.0));
vec3 c=clamp(b+n+smoothstep(0.35,0.5,r)*u_p_edge*0.25,0.0,1.0); ` + OUTM + ` }` },
    ],
  } as SxEffect,

  // ================================================================ Time
  {
    def: {
      type: 'sx_echo_trails', name: 'S_Echo Trails', category: 'time', heavy: true,
      description: 'S_Echo Trails: estelas del frame anterior con offset direccional, decay y blend — necesita reproducción continua.',
      params: [P('decay', 'Decay', 0, 0.98, 0.01, 0.75), P('dx', 'Offset X (%/f)', -50, 50, 0.5, 0),
        P('dy', 'Offset Y (%/f)', -50, 50, 0.5, 0), P('mode', 'Echo Operator', 0, 2, 1, 0, ['Maximum', 'Add', 'Screen']),
        P('hue', 'Echo Hue (deg)', 0, 360, 1, 0), P('sat', 'Echo Tint', 0, 1, 0.01, 0), P('strength', 'Strength', 0, 2, 0.01, 1)],
    },
    history: true,
    passes: [
      { input: 'hist', fs: SH + `uniform float u_p_decay,u_p_dx,u_p_dy,u_p_mode,u_p_hue,u_p_sat,u_p_strength;
void main(){ vec4 o=T(u_orig,v_uv);
vec2 off=vec2(u_p_dx,u_p_dy)*0.01;
vec3 h=T(u_tex,v_uv-off).rgb;
vec3 tinted=hsv2rgb(vec3(u_p_hue/360.0,u_p_sat,1.0))*luma(h);
vec3 h2=mix(h,tinted,u_p_sat)*u_p_decay;
vec3 c;
if(u_p_mode<0.5) c=max(o.rgb,h2);
else if(u_p_mode<1.5) c=o.rgb+h2*u_p_strength;
else c=1.0-(1.0-o.rgb)*(1.0-clamp(h2,0.0,1.0));
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }` },
    ],
  } as SxEffect,
  {
    def: {
      type: 'sx_echo_smear', name: 'S_Echo Smear', category: 'time', heavy: true,
      description: 'S_Echo Smear: fantasma del frame anterior mezclado con el actual — dream smear de anime.',
      params: [P('strength', 'Strength', 0, 1, 0.01, 0.5), P('mode', 'Mode', 0, 2, 1, 0, ['Ghost', 'Retain', 'Melt'])],
    },
    history: true,
    passes: [
      { input: 'hist', fs: SH + `uniform float u_p_strength,u_p_mode;
void main(){ vec4 o=T(u_orig,v_uv); vec3 h=T(u_tex,v_uv).rgb;
vec3 c;
if(u_p_mode<0.5) c=mix(o.rgb,h,u_p_strength*0.5)+h*u_p_strength*0.3;
else if(u_p_mode<1.5) c=max(o.rgb,h*u_p_strength);
else c=o.rgb+(h-o.rgb)*u_p_strength;
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }` },
    ],
  } as SxEffect,
  X('sx_flicker_pro', 'S_Flicker Pro', 'time',
    'S_Flicker Pro: parpadeo de exposición con semilla y velocidad — inestabilidad de proyector.', [
    P('amount', 'Flicker Amount', 0, 1, 0.01, 0.2), P('speed', 'Speed', 0.5, 30, 0.5, 8),
    P('seed', 'Seed', 0, 100, 1, 0), MIXP,
  ], `uniform float u_p_amount,u_p_speed,u_p_seed,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv);
float n=h21(vec2(floor(u_time*u_p_speed),u_p_seed))-0.5;
float n2=h21(vec2(floor(u_time*u_p_speed)+0.7,u_p_seed*2.3))-0.5;
vec3 c=o.rgb*(1.0+(n*2.0+n2*0.6)*u_p_amount); ` + OUTM + ` }`),
  X('sx_strobe_rgb', 'BCC RGB Strobe', 'time',
    'BCC RGB Strobe: estrobo de color a ritmo libre — cicla RGB, flash blanco o inversión.', [
    P('rate', 'Rate (Hz)', 0.5, 30, 0.5, 8),
    P('mode', 'Mode', 0, 2, 1, 0, ['RGB Cycle', 'White Flash', 'Invert']),
    P('amount', 'Depth', 0, 1, 0.01, 0.6), MIXP,
  ], `uniform float u_p_rate,u_p_mode,u_p_amount,u_p_mix;
void main(){ vec4 o=T(u_orig,v_uv); float ph=mod(floor(u_time*u_p_rate),3.0);
vec3 c;
if(u_p_mode<0.5){ vec3 tint=ph<0.5?vec3(1.0,0.15,0.15):(ph<1.5?vec3(0.2,1.0,0.2):vec3(0.25,0.35,1.0));
c=mix(o.rgb,o.rgb*tint,u_p_amount); }
else if(u_p_mode<1.5){ c=mix(o.rgb,o.rgb*1.6,u_p_amount*fract(u_time*u_p_rate)); }
else { c=mix(o.rgb,1.0-o.rgb,u_p_amount*fract(u_time*u_p_rate)); } ` + OUTM + ` }`),
  X('sx_beat_pulse_pro', 'BCC Beat Reactor Lite', 'time',
    'BCC Beat Reactor Lite: pulso al BPM con zoom, brillo y separación RGB cayendo en cada beat.', [
    P('bpm', 'BPM', 40, 240, 1, 128), P('decay', 'Pulse Decay', 1, 12, 0.1, 5),
    P('zoom', 'Zoom Pulse', 0, 100, 1, 30), P('bright', 'Brightness Pulse', 0, 1, 0.01, 0.25),
    P('rgb', 'RGB Split Pulse', 0, 100, 1, 40), ...CTR,
  ], `uniform float u_p_bpm,u_p_decay,u_p_zoom,u_p_bright,u_p_rgb,u_p_cx,u_p_cy;
void main(){ float beat=fract(u_time*u_p_bpm/60.0);
float env=exp(-beat*u_p_decay*8.0);
vec2 c2=vec2(u_p_cx,u_p_cy);
vec2 uv=c2+(v_uv-c2)/(1.0+u_p_zoom*env*0.15);
vec4 o=T(u_orig,uv);
float rs=u_p_rgb*env*0.008;
vec3 c=vec3(T(u_orig,uv+vec2(rs,0.0)).r,o.g,T(u_orig,uv-vec2(rs,0.0)).b)*(1.0+u_p_bright*env);
gl_FragColor=vec4(clamp(c,0.0,1.0),o.a); }`),
  X('sx_speed_pull', 'S_SpeedPull', 'time',     'S_SpeedPull: estiras de velocidad radiales hacia un centro — warp de impulso para transiciones.', [
    ...CTR, P('pull', 'Pull Strength', 0, 2, 0.01, 0.6), P('samples', 'Samples', 4, 32, 1, 16), MIXP,
  ], `uniform float u_p_cx,u_p_cy,u_p_pull,u_p_samples,u_p_mix;
void main(){ vec2 c2=vec2(u_p_cx,u_p_cy);
vec4 acc=vec4(0.0); float w=0.0;
for(int i=0;i<32;i++){ if(float(i)>=u_p_samples) break;
float t=float(i)/max(u_p_samples,1.0);
vec2 uv=mix(v_uv,c2,t*t*u_p_pull*0.6);
acc+=T(u_orig,uv); w+=1.0; }
vec4 o=T(u_orig,v_uv);
vec3 c=acc.rgb/max(w,1.0); ` + OUTM + ` }`, true),
]

// ================================================================ Premium wipes (mismo sistema que los S_Wipe* de fxpack, patrones nuevos)
const WIPE2 = SH + `uniform float u_p_percent,u_p_soft,u_p_cx,u_p_cy,u_p_angle,u_p_rot,u_p_freq,u_p_seed,u_p_speed,u_p_border,u_p_bhue,u_p_bsat,u_p_bbright,u_p_glow,u_p_invert;
float pat(vec2 uv){
  float asp=u_res.x/u_res.y;
  vec2 c=vec2(u_p_cx,u_p_cy);
  vec2 q=rot2(uv-c,u_p_rot*0.0174533); q.x*=asp;
  float r=length(q); float th=atan(q.y,q.x);
  float F=max(u_p_freq,0.5); float t=u_time*u_p_speed;
  vec2 d=vec2(cos(u_p_angle*0.0174533),sin(u_p_angle*0.0174533));
  __MODE__
}
void main(){
  vec4 o=T(u_orig,v_uv);
  float v=pat(v_uv); if(u_p_invert>0.5) v=1.0-v;
  float pr=u_p_percent/100.0; float sw=max(u_p_soft,0.001);
  float thr=pr*(1.0+sw)-sw*0.5;
  float alpha=smoothstep(thr-sw*0.5,thr+sw*0.5,v);
  float e=1.0-smoothstep(0.0,max(u_p_border,0.0001),abs(v-thr));
  vec3 bc=hsv2rgb(vec3(u_p_bhue/360.0,u_p_bsat,1.0))*u_p_bbright;
  vec3 c=mix(o.rgb,bc,clamp(e,0.0,1.0))+bc*e*u_p_glow;
  gl_FragColor=vec4(c,o.a*alpha);
}`
const W2_MODES: [string, string, number, string][] = [
  ['zigzag', 'S_WipeZigzag', 6,
    `float x=dot(q,d)*0.9+0.5;
float zig=abs(fract(dot(q,vec2(-d.y,d.x))*F*0.35)-0.5)*0.22;
return clamp(x+zig,0.0,1.0);`],
  ['hexagon', 'S_WipeHexagon', 8,
    `vec2 hp=q*F*3.0; hp.x*=1.1547; hp.y+=mod(floor(hp.x),2.0)*0.5;
vec2 hf=abs(fract(hp)-0.5);
float hd=max(dot(hf,vec2(0.866025,0.5)),hf.y);
return clamp(hd*1.5+h21(floor(hp))*0.1,0.0,1.0);`],
  ['diamond', 'S_WipeDiamond', 4,
    `return clamp((abs(dot(q,d))+abs(dot(q,vec2(-d.y,d.x))))*0.75,0.0,1.0);`],
  ['spiral', 'S_WipeSpiral', 4,
    `return clamp(fract(th/6.28318+0.5+r*F*0.4),0.0,1.0);`],
  ['waves', 'S_WipeWaves', 6,
    `float x=dot(q,d)*0.9+0.5+sin(dot(q,vec2(-d.y,d.x))*F*4.0+t)*0.08;
return clamp(x,0.0,1.0);`],
  ['pinwheel', 'S_WipePinwheel', 5,
    `float bl=max(2.0,floor(F*2.0));
return clamp(fract(th/6.28318*bl+0.5+r*0.35),0.0,1.0);`],
]
for (const [suffix, nm, fdef, mode] of W2_MODES) {
  PREMIUM_B.push({
    def: {
      type: `sx_wipe_${suffix}`, name: nm, category: 'stylize',
      description: `Transición premium tipo Sapphire (${nm}): keyframe Wipe Percent 0 → 100 para barrar el layer.`,
      params: [
        P('percent', 'Wipe Percent', 0, 100, 0.1, 0), P('soft', 'Edge Softness', 0, 1, 0.01, 0.1),
        P('cx', 'Wipe Center X', -0.5, 1.5, 0.001, 0.5), P('cy', 'Wipe Center Y', -0.5, 1.5, 0.001, 0.5),
        P('angle', 'Wipe Angle', -360, 360, 0.5, 0), P('rot', 'Rotate', -360, 360, 0.5, 0),
        P('freq', 'Frequency / Scale', 0.5, 100, 0.1, fdef), P('seed', 'Seed', 0, 100, 1, 0), P('speed', 'Speed', 0, 10, 0.01, 1),
        P('border', 'Border Width', 0, 0.3, 0.001, 0.02), P('bbright', 'Border Brightness', 0, 4, 0.01, 1),
        P('bhue', 'Border Hue', 0, 360, 1, 200), P('bsat', 'Border Saturation', 0, 1, 0.01, 0.4), P('glow', 'Edge Glow', 0, 4, 0.01, 0.5),
        P('invert', 'Invert', 0, 1, 1, 0),
      ],
    },
    passes: [{ input: 'orig', fs: WIPE2.replace('__MODE__', mode) }],
  })
}

export type { SxPass }
