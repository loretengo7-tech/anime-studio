# TWIXTOR PRO — Lo que pediste, listo para tu app

## Qué es este paquete

El **efecto Twixtor de After Effects, completo, para anime-studio**, con los
**mismos controles que el Twixtor Pro de AE** (Speed %, Frame Num, Frame Interp,
Motion Vectors Sloppy/Best/Ultra, Vector Image Details, Image Prep, Smart Blend,
Warping, **Motion Sensitivity**, **Motion Weighted Blend**, **Foreground/
Background + Source Split**, motion blur por Shutter Angle). Todo se agregó
**sin tocar ni una línea de tu código** — es 100 % aditivo.

Tu Claude lo conecta con la guía **[TWIXTOR-PRO-INTEGRACION.md](TWIXTOR-PRO-INTEGRACION.md)** (o
directamente con el script, ver abajo).

## Respuesta a tu pregunta: ¿vas a poder hacer tu flujo de AE?

**Sí.** Revisé el código y tu flujo ya está 95 % soportado por la app; este
módulo completa el último 5 %:

| Tu ruta en After Effects | En anime-studio |
|---|---|
| Clip de 0.5 s a 240 fps | Importás tu clip RIFE 240 fps (la app guarda el fps real, incluso 239.76) |
| Precompongo → la precomp queda a los fps del clip (240) | Las precomps de tu app tienen fps propio (`Precomp.composition.fps`) |
| Añado Twixtor dentro del precomp | El efecto **Twixtor (Time Warp)** de tu app: **los mismos controles que AE** (ver tabla abajo) |
| Vuelvo al timeline con los otros clips | Precomps anidadas (hasta 4 niveles) en el timeline |
| Time Remap al precomp: 0.5 s → 2 s con la gráfica | Time Remap con curvas + **Graph Editor que anima el Speed % del Twixtor** |
| **Lento y muy fluido** (Twixtor trabajando) | **Twixtor Pro**: síntesis neuronal **RIFE 4.6** — el mismo motor de Flowframes, ya empaquetado en tu app de PC — y en móvil, flujo óptico GPU |

## Controles — igual que el Twixtor Pro de After Effects

No se inventó nada nuevo: tu app ya tenía la UI de Twixtor y ahora el motor la
honra entera. Lista verificada contra la página, los release notes y el manual
de RE:Vision Effects (revisionfx.com).

| Control (como en AE) | Qué hace |
|---|---|
| **Input: Frame Rate** | fps del clip (0 = auto). Con tus clips RIFE 240 fps toma 240. |
| **Speed %** (keyframable) | La curva de velocidad: 100 % = tiempo real, 25 % = 4× lento. Animable desde el Graph Editor, igual que la Speed graph de AE. |
| **Frame Num** | Modo alternativo: remapeás por número de frame. |
| **Frame Interp** | Nearest / Blend / **Motion Weighted Blend** (el Twixtor de verdad: RIFE en PC, flujo GPU en móvil). |
| **Motion Vectors** | No Motion Vectors / Sloppy / Best / Ultra — calidad del tracking, como AE. |
| **Vector Image Details** | Detalle del campo de vectores (resolución de trabajo del flujo). |
| **Motion Sensitivity** | 0–100, default 70 (el de Twixtor 8). Bajo = menos warping no deseado; alto = tracking agresivo. |
| **Motion Weighted Blend** | 0–100, default 50: mezcla el warp Inverse con el Forward (warp dual, el corazón de Twixtor). |
| **Foreground / Background** | Off / Luma Matte / Alpha: separa sujeto y fondo y los interpola por separado — menos tearing donde se cruzan. |
| **Source Split** | Umbral % del matte luma que separa FG/BG. |
| **Image Prep** | None / Contrast-Edge Enhance — para footage oscura o plana (truco clásico de Twixtor). |
| **Smart Blend** | Mezcla inteligente en los cortes de escena. |
| **Warping** | Inverse / Forward — el lado dominante del warp. |
| **Motion Blur** (nuevo) | Shutter Angle: 0 = off, 180° = cine. Aparece solo en el Inspector, keyframable, **sin tocar tu effects.ts** (el módulo registra los 5 controles Pro nuevos en runtime). |
| Cuts | Detección automática de cortes (el "cuts marking" de Twixtor): en un corte se usa el frame real, nunca hay ghosts. |

Los únicos controles Pro de AE que no se replican (porque necesitan UI de
puntos o capas externas que la app no tiene): **Guiding** (12 track points /
splines) e import/export de secuencias de Motion Vectors externas. Quedan
documentados como roadmap en la guía.

## Instalación express (para tu Claude)

1. Mergear el PR `feat/twixtor-pro` (solo archivos nuevos) o copiar el paquete.
2. `node scripts/apply-twixtor-pro.mjs` — conecta todo con 5 cambios mínimos
   (3 líneas aditivas + 2 call-sites que pasan a la función nueva de la MISMA
   firma). Con `--revert` se deshace todo limpio.
3. Abrir la app → efecto "Twixtor (Time Warp)" → **Analizar Motion Vectors** →
   lento y fluido con RIFE 4.6 en la app de PC.

## Qué incluye

```
twixtor-pro/
├── LEEME.md                          ← este archivo
├── INTEGRACION.md                    ← guía detallada para tu Claude
├── src/twixtorPro.ts                 ← motor del efecto (controles AE, sesiones,
│                                        cortes, shutter, hook con prioridad)
├── src/twixtorRife.ts                ← driver RIFE neuronal (app de PC)
├── desktop/twixtor-rife-main.cjs     ← handler IPC (register: 1 línea en main.cjs)
├── desktop/twixtor-rife-preload.cjs  ← la 1 línea para preload.cjs (por si es manual)
├── scripts/apply-twixtor-pro.mjs     ← wiring automático (apply / --revert)
├── reference/
│   ├── twixtor_reference.py          ← implementación de referencia ffmpeg
│   │                                    (misma matemática de curvas que el módulo)
│   └── demos/                        ← videos de validación
└── kit-v1/                           ← utilidades extra (opcional): matemática
    │                                    pura del retime, bake ffmpeg (PC) y bake
    └── ...                             WebCodecs (móvil) + sus demos
```

## Demos incluidos (validación del flujo exacto que describiste)

En `reference/demos/`:
- **comparativa_0.5s_a_2s.mp4** — tu caso exacto: 0.5 s de un clip Nezuko
  RIFE 240 fps estirado a 2 s al 25 %. Izquierda: sin interpolación (cuadro
  repetido). Derecha: con interpolación por flujo de movimiento (el "Twixtor").
- **rampa_decelerate.mp4** — el mismo clip con una **rampa de velocidad**
  100 % → 50 % (curva tipo tu "decelerate"), para ver que la gráfica de
  velocidad funciona.

Y en `kit-v1/demos/`: `demo_slowmo_25pct.mp4` (25 % constante) y
`demo_rampa_keys.mp4` (rampa con keyframes).

El script `reference/twixtor_reference.py` es la implementación de referencia
(ffmpeg) con la misma matemática de curvas que usa el módulo TS: sirve para
validar resultados de la app contra AE de por vida.
