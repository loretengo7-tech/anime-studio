# TWIXTOR PRO — Guía de integración para anime-studio

> **Para el Claude que integra:** este documento fue diseñado contra el código
> REAL del repo `anime-studio` (commit `57dd00ca`, branch `main`). Todos los
> contratos que usa el módulo existen y se verificaron línea por línea.
> El PR `feat/twixtor-pro` es **100 % aditivo**: solo agrega archivos nuevos,
> no modifica ni una línea del código existente.

---

## 1. Qué resuelve

La app ya tiene un efecto `twixtor` completo (efecto + Speed % keyframable +
Graph Editor + precomps con fps propio + Time Remap). Lo único que le falta
para igualar a Twixtor de After Effects es **calidad de síntesis de cuadros
intermedios**: el motor actual es flujo óptico Horn–Schunck en WebGL que la
propia app describe honestamente como *"motion interpolation — NOT neural
Twixtor/RIFE grade"* (`panels.tsx:790`, `SpeedPanel.tsx:282`).

**Twixtor Pro agrega la síntesis neuronal RIFE 4.6** (el mismo motor que
Flowframes) al pipeline existente, usando el `rife-ncnn-vulkan` que **ya viene
empaquetado por el CI en la app de PC** (`desktop/main.cjs:179-197`,
`resources/ai/rife/rife-v4.6`) pero que hoy solo se usa en el Video Lab
offline, no en el efecto Twixtor del timeline.

En móvil (Capacitor, sin Vulkan) la sesión cae automáticamente al motor de
flujo óptico GPU actual — el módulo es un *upgrade* de backend, no un reemplazo.

---

## 2. Los controles: idénticos a Twixtor de After Effects

**No se inventa ninguna UI nueva.** El efecto `twixtor` de la app ya expone la
interfaz de Twixtor (`effects.ts` L30-43) y el módulo los HONRA TODOS:

| Control (igual que AE) | Param en la app | Qué hace Twixtor Pro con él |
|---|---|---|
| Input: Frame Rate | `inputFps` | fps de fuente; `0 = auto` toma el fps real del asset (240, 239.76, ...) |
| Time Remap Mode | `mode` | Speed % o Frame Num — resuelto por `speed.ts twixtorSourceTime()` (integración de la curva a 120 Hz, igual que AE) |
| Speed % (keyframable) | `speed` | curva integrada por `speed.ts`; el **Graph Editor** la anima (`fx:<id>:speed`) |
| Frame Num (keyframable) | `frameNum` | ídem en modo Frame Num |
| Frame Interp | `interp` | **Nearest** → sin interp · **Blend** → mezcla ponderada · **Motion Weighted Blend** → motor completo: **RIFE** (PC) o flujo GPU (móvil) |
| Motion Vectors | `vectors` | No Motion Vectors / Sloppy / Best / Ultra → calidad del motor (Sloppy = res baja, Best = alta, como Twixtor) |
| Vector Detail | `vectorDetail` | detalle del campo de vectores → escala la resolución de trabajo del flujo (0.5 = 1×, rango efectivo 0.5×–1.5×) |
| Image Prep | `imagePrep` | None / Contrast-Edge Enhance — pre-proceso para footage oscura o plana (mejora el tracking, igual que en Twixtor) |
| Smart Blend | `smartBlend` | en cortes de escena: mezcla cruzada suave en vez de corte seco |
| Warping | `warping` | Inverse = flujo bidireccional A→B · Forward = flujo estimado B→A |
| Cuts marking | (auto) | detección automática de cortes por luma (umbral 0.18, el mismo del Video Lab); en el corte se usa el frame real |
| Motion blur | `shutterAngle` **(nuevo, registrado en runtime)** | Shutter Angle 0–360° (0 = off), el "add or remove motion blur" de Twixtor. El módulo lo agrega a la UI **sin tocar `effects.ts`** (muta el registro en runtime; el Inspector lo renderiza genéricamente y el Graph Editor lo anima) |

El flujo AE completo — precomp a los fps del clip → Twixtor → Time Remap con
gráfica → lento y fluido — funciona con la combinación de `speed.ts` +
`precompInnerTime` (ya existía) + este módulo (la síntesis).

---

## 3. Contratos existentes que el módulo usa (verificados en el repo)

| Archivo | Línea aprox. | Contrato |
|---|---|---|
| `src/lib/engine/speed.ts` | L125-146 | `twixtorSourceTime(clip, localTime, autoFps)` — integra Speed % (keyframes) y Frame Num. El módulo NO recalcula esto: llama a `clipSourceTime()` que ya lo resuelve (remap → twixtor → curva → speed). |
| `src/lib/engine/speed.ts` | L157-162 | `precompInnerTime(clip, localTime, pc.composition.fps)` — Twixtor sobre capas precomp. El flujo AE del usuario ya funciona por acá. |
| `src/lib/engine/effects.ts` | L12, L30-43 | `EFFECT_DEFS` (array exportado y mutable) + efecto `twixtor`. El módulo registra `shutterAngle` en runtime sobre esa entrada. |
| `src/lib/engine/compositor.ts` | L32, L2083-2125 | `TextureSource = HTMLVideoElement | HTMLImageElement | ImageBitmap | HTMLCanvasElement`. Video: `st = clipSourceTime(vc, effLocal)` → `provider.get(vc, st)`. Precomp: `renderPrecomp(..., precompInnerTime(...), provider, ...)` → **la síntesis aplica también dentro de precomps anidadas** (hasta 4 niveles). |
| `src/lib/media/mediaManager.ts` | L40-45, L55, L216 | `synthesisHook(clip, sourceTime)` y `synthesisCovers(clip, sourceTime)` (puntos de inyección), `urlOf(assetId)`, `assets: Map<string, AssetMeta>`, `seek(el, t, {exact, capMs})`. |
| `src/lib/engine/interpolation.ts` | L24, L1359-1369, L1460 | `InterpQuality`, `PairInterpolator(quality, outMaxDim).setPair(a,b).synth(t)`, `buildInterpSession(clip, sourceDuration, sampleFps, onProgress, quality)`. El módulo reutiliza `PairInterpolator` como backend `'flow'` y copia el patrón de extracción por seeks exactos. |
| `src/lib/media/mp4Frames.ts` | L134 | `decodeAllFrames(blob, onFrame, opts) → { count, fps, width, height }` — extracción WebCodecs sin seeks (usada para archivos ≤128 MB; fallback por seeks si no parsea). |
| `desktop/main.cjs` | L179-197 | `aiTools()` → `{ rife, rifeModel, esrgan, ... }` (binario y modelo bajo `resources/ai/`); `runTool(exe, args, opts)`; patrón RIFE probado `-i dir -o dir -m model -n N -f %08d.png`. |
| `desktop/preload.cjs` | L1-15 | `contextBridge.exposeInMainWorld('animeStudioDesktop', {...})` — acá agrega 1 línea el wiring. |
| `src/components/editor/Inspector.tsx` | L546, L581-615 | El panel `TwixtorVectors` renderiza `def.params.map(...)` genérico (los params nuevos aparecen solos) y llama `buildInterpSession(c, used, fps, onProgress, quality)` — misma firma que `buildTwixtorProSession`. |
| `src/components/editor/SpeedPanel.tsx` | L12, L113-171 | `bakeTwixtor()` hornea los cuadros del tramo lento. |
| `src/lib/engine/playback.ts` | L86 | `if (doc && hasSmoothInterp(doc)) ensureInterpSessions(doc)` — ancla para restaurar sesiones al abrir proyecto. |
| `src/lib/engine/interpolation.ts` | L1415-1437 | El motor actual instala su hook igual (`mediaManager.synthesisHook`); el de Twixtor Pro tiene prioridad y encadena al anterior (nada se pierde). |

---

## 4. Instalación (dos caminos)

### Camino A (recomendado): merge del PR + script

1. Mergear el PR `feat/twixtor-pro` (solo agrega archivos nuevos).
2. Correr el wiring:

```bash
cd source
node scripts/apply-twixtor-pro.mjs          # aplica
node scripts/apply-twixtor-pro.mjs --revert # deshace (restaura backups)
```

El script es idempotente, guarda backups en `.twixtor-pro-backup/` y hace
exactamente esto:

| # | Archivo | Cambio | Tipo |
|---|---|---|---|
| 1 | `desktop/preload.cjs` | +1 línea junto a `aiTools`: `twixtorRife: payload => ipcRenderer.invoke('as:twixtor-rife', payload),` | aditivo |
| 2 | `desktop/main.cjs` | +1 línea al final: `require('./twixtor-rife-main.cjs').register({ aiTools, runTool })` (hoisting de function declarations lo hace válido) | aditivo |
| 3 | `Inspector.tsx` | el import dinámico de `buildInterpSession` pasa a `buildTwixtorProSession` de `@/lib/engine/twixtorPro` (misma firma de 5 args) | 1 call-site |
| 4 | `SpeedPanel.tsx` | ídem en `bakeTwixtor` (+1 línea de import) | 1 call-site |
| 5 | `playback.ts` | +1 línea tras el `ensureInterpSessions`: `void import('./twixtorPro').then(m => m.restoreTwixtorProSessions(doc))` | aditivo |

### Camino B: manual (los mismos 5 cambios a mano)

Los archivos del módulo ya están en `src/lib/engine/` después del merge; los
cambios son exactamente los de la tabla. Sin los pasos 3-4 el módulo también
funciona (la sesión se construye con `buildTwixtorProSession` desde cualquier
lado), pero el botón "Analizar Motion Vectors" y el bake del SpeedPanel seguirían
llamando al motor anterior.

### Paso final (siempre): llamar a los builders del módulo

- `buildTwixtorProSession(clip, sourceDuration, sampleFps, onProgress?, quality?, opts?)` — misma firma que `buildInterpSession` + `opts` opcional (`{ backend, shutterDeg, outFps, isCancelled }`). **Instala el hook sola** la primera vez.
- `restoreTwixtorProSessions(doc, outFps?)` — reconstruye las sesiones de los clips con `smoothInterp` al abrir proyecto.
- `setTwixtorOutputMax(px)` — opcional en export, junto a `setInterpOutputMax` (`exporter.ts` L101 y L581) para exportar a resolución completa.

### Nota de diseño: por qué cero modificaciones

- **Hook con prioridad + cadena**: `installTwixtorProHook()` guarda el hook anterior (`installSynthesisHook` del motor actual) y le delega lo que no cubre. Es resistente: si el motor viejo limpia el puntero (`clearSynthesisHook`), se reinstala en la próxima llamada.
- **Params nuevos en runtime**: `registerTwixtorProControls()` agrega `shutterAngle` a la entrada `twixtor` de `EFFECT_DEFS` (idempotente). `EFFECT_DEFS` es un array exportado — no hay que tocar `effects.ts`.
- **El blob del asset**: el módulo usa `mediaManager.urlOf(assetId)` (misma fuente que el motor actual): `fetch` + `decodeAllFrames` para archivos ≤128 MB (una sola pasada, sin seeks — ideal para los clips RIFE cortos) y fallback por seeks exactos (`mediaManager.seek(el, t, {exact:true, capMs:4000})`, techo de 1024 frames con muestreo) para cualquier otro caso.
- **Eventos**: al quedar lista una sesión emite `as-twixtor-ready` y también `as-interp-ready` (el evento que el playback ya escucha para limpiar su cache y re-renderizar).

---

## 5. QA — casos de prueba sugeridos

1. **Flujo completo del usuario**: precomp a 240 fps con un clip RIFE + efecto
   twixtor (Speed 25 %) → precomp padre con Time Remap 0.5 s → 2 s → comparar
   contra el video de referencia AE. Con backend `rife` el resultado es de la
   misma familia que su pipeline de AE (RIFE 4.6).
2. **Rampa con gráfica**: Speed % keyframes 100→25 en el Graph Editor; el bake
   hornea slots con `frac` variable por par (sin saltos en la rampa).
3. **Frame Interp** = Nearest / Blend / Motion Weighted Blend → verificar que
   el backend cambia (nearest / blend / rife-flow) — igual que Twixtor.
4. **Motion Vectors** = Sloppy / Best / Ultra → cambia la calidad (tamaño de
   trabajo y grilla RIFE 4 / 8 / 12).
5. **Shutter Angle**: 180° en acción rápida → motion blur visible; 0 → off.
   (El control aparece en el Inspector sin tocar effects.ts.)
6. **Image Prep** = Contrast/Edge Enhance con footage oscura → el flujo pega
   mejor; el frame final sale de la fuente sin alterar (el enhance es solo para
   el tracking).
7. **fps no enteros**: clip 239.76 fps → `inputFps` auto toma 239.76; sin drift
   (los tiempos de fuente son en segundos, no en índices).
8. **Cortes de escena**: clip con corte dentro de la ventana → en el corte se
   usa el frame real (sin ghosts); con Smart Blend → cruzado suave.
9. **Precomp anidada**: Twixtor dentro de un precomp dentro de otro precomp →
   el gancho aplica porque `provider.get` pasa el mismo `mediaManager`.
10. **Reabrir proyecto**: clip con `smoothInterp` persistido → `restoreTwixtorProSessions` lo reconstruye en background.
11. **Móvil**: sin `animeStudioDesktop.twixtorRife` → `autoBackend()` cae a
    `'flow'`; la UI muestra el backend elegido (evento `as-twixtor-ready`).
12. **Export**: renderizar 60 fps con la sesión lista → frames sintetizados en
    el MP4 final, sin seeks del decodificador durante los tramos cubiertos.

## 6. Limitaciones honestas (mantener la transparencia de la app)

- RIFE requiere la **app de PC con GPU Vulkan** (build CI con `resources/ai`);
  en móvil y web el módulo usa el flujo óptico GPU actual (mejor que blend,
  no neural). No hay cloud ni modelo remoto.
- El bake hornea 60 slots/s sobre la ventana cubierta: en ventanas muy largas
  conviene hornear por tramos (el usuario ya lo hace por clip).
- Los extras Pro de Twixtor (Guides / track points, Foreground/Background,
  Slicing, import/export de vectores) NO están implementados — la UI del
  efecto de la app tampoco los tenía. Quedan como roadmap.
- Los demos de `reference/demos/` se generaron con el script de referencia
  (`twixtor_reference.py`, ffmpeg) que implementa la misma matemática de curva
  (integración de Speed % a 120 Hz, igual que `twixtorSourceTime`) para tener
  un contraste objetivo: nearest vs mci vs rampa. El módulo NO usa ffmpeg.
