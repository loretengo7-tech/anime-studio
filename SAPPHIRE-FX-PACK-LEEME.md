# SAPPHIRE & BCC FX PACK — LEEME para revisión

Branch: `feat/sapphire-bcc-fx-pack` (desde `main`)

## Qué es

Primera oleada del pack premium: **89 efectos GPU nuevos** en el espíritu de las suites Sapphire / BCC, implementados como shaders GLSL ES 1.00 originales (WebGL1) sobre el sistema de pases multi-FBO que ya usa `fxpack.ts`. **No se copió código de terceros**: los nombres tipo `S_*` / `BCC *` se usan solo por compatibilidad de referencia; cada shader es una implementación propia.

- Nombres de efectos: inglés (estándar del rubro, igual que AE).
- Descripciones: español.
- Todos los parámetros son numéricos, con rango y default, **keyframables** y expuestos al sistema de herramientas de IA igual que el resto del catálogo.

## Archivos nuevos

| Archivo | Contenido |
| --- | --- |
| `src/lib/engine/sfxShared.ts` | Header GLSL compartido (ruido, voronoi, hsv), helpers de params y el par de pases de blur separable. |
| `src/lib/engine/sapphirePack.ts` | Parte A: Lighting (11) + Blur/Focus (9) + Distort (13). Exporta `PREMIUM_A` y el barrel `PREMIUM_FX`. |
| `src/lib/engine/sapphirePack2.ts` | Parte B: Color (16) + Keys/Matte (7) + Generate/Simulate (9) + Stylize (12) + Time (6) + 6 wipes premium. Exporta `PREMIUM_B`. |
| `src/lib/engine/sapphireRuntime.ts` | Registro en runtime: sube los defs a `FX_PACK_DEFS` y extiende `FxChain` (ver abajo). |

## Cambio en archivo existente: UNA línea

`src/lib/engine/effects.ts` — después del import de `fxpack`:

```ts
import './sapphireRuntime' // Sapphire & BCC FX pack: registra defs + enseña a FxChain a ejecutarlos
```

Esa línea garantiza el orden: `fxpack` se inicializa primero; después el runtime registra los defs (antes de que `EFFECT_DEFS` se evalúe) y parchea `FxChain`. **No se tocó** `fxpack.ts`, `compositor.ts`, `effects.ts` (lógica), render, engine core ni nada más.

## Cómo se integra en runtime (sapphireRuntime.ts)

1. **Catálogo**: `FX_PACK_DEFS.push(...PREMIUM_FX.map(e => ({ ...e.def, pack: 'Sapphire & BCC' })))` con guard anti-doble-push (HMR-safe). `effects.ts` ya hace `...FX_PACK_DEFS` dentro de `EFFECT_DEFS`, así que los 89 efectos aparecen en el catálogo/UI/AI sin cambios extra.
2. **Render**: `FxChain.wants` (estático) ahora también reporta efectos del pack, y `FxChain.prototype.apply` ejecuta primero las cadenas del pack con un runner propio (`SxRunner`) que replica exactamente la semántica de pases de fxpack (pooled FBOs, `u_tex/u_orig/u_aux`, `u_dir/u_radius`, `scale`, history de frame previo, `evalEffectParam` para keyframes) y luego delega el resto de efectos al `apply` original. Guard `__sxPatched` anti doble parche.

**Alternativa más limpia (si el reviewer la prefiere)**: mover el array `PREMIUM_FX` dentro de `fxpack.ts` (2 líneas: import + spread en `EFFECTS`/`MULTI`) y borrar el patch de `sapphireRuntime.ts` dejando solo el push de defs. Ambos caminos usan los mismos objetos de pases.

## Los 89 efectos

### Lighting (11)
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_glow_beautiful` | S_BeautifulGlow | Threshold, Radius, Intensity, Glow Saturation, Mix (multi-pase) |
| `sx_glow_hotspots` | S_Hotspots | Threshold, Intensity, Hue, Sat, Mix |
| `sx_glow_streaks` | S_Streaks | Angle, Length, Threshold, Intensity, Mix |
| `sx_drops_lens` | S_Drops | Drops (grid), Fall Speed, Refraction, Seed, Mix |
| `sx_glow_blink` | S_Blink | Blinks/sec, Brightness, Threshold, Blink Speed (3 modos), Mix |
| `sx_glow_aura_fx` | S_GlowAura | Edge Threshold, Intensity, Aura Hue, Pulse, Mix |
| `sx_halo_soft` | BCC Halo | Dark Threshold, Radius, Intensity, Hue, Sat, Mix (multi-pase) |
| `sx_glint_rainbow` | S_GlintRainbow | Threshold, Intensity, Rainbow Freq, Spread, Mix |
| `sx_starburst_fx` | S_Starburst | Spikes, Angle, Spike Width, Threshold, Intensity, Mix |
| `sx_flare_advanced` | BCC Lens Flare Advanced | Source X/Y, Intensity, Streak, Ghosts, Halo Ring, Hue, Mix |
| `sx_spotlight_soft` | S_SpotLight | Center X/Y, Radius, Softness, Inner Gain, Outer Dark, Mix |

### Blur / Focus (9)
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_defocus_iris` | S_Defocus Iris | Defocus px, Highlight Boost, Mix (multi-pase) |
| `sx_bokeh_shape` | BCC Bokeh Shape | Bokeh px, Iris Shape (5 formas), Threshold, Intensity, Mix |
| `sx_rack_focus_pro` | S_Rack Focus | Focus Position, Focus Range, Defocus px, Mix |
| `sx_cross_blur` | S_CrossBlur | Horizontal px, Vertical px, Mix |
| `sx_smear_dir` | S_BlurMotion Smear | Angle, Smear px, Falloff, Mix |
| `sx_prism_split` | BCC Prism | Angle, Distance, Dispersion, Mix |
| `sx_soft_focus` | S_SoftFocus | Radius, Diffusion, Mix (multi-pase) |
| `sx_iso_blur_pro` | S_Blur Isotropic | Radius, Mix (multi-pase, radios grandes) |
| `sx_radial_mix` | S_RadialBlur Pro | Center X/Y, Zoom, Spin, Mix |

### Distort (13)
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_warp_puffs` | S_WarpPuffs | Amplitude, Frequency, Speed, Evolution, Mix |
| `sx_warp_chroma` | S_WarpChroma | Amplitude, Frequency, Speed, Seed, Mix |
| `sx_warp_polar` | S_WarpPolar | Amount, Type (Rect↔Polar), Mix |
| `sx_warp_liquid` | S_WarpLiquid | Amplitude, Frequency, Speed, Mix |
| `sx_warp_heat` | S_HeatHaze | Amplitude, Frequency, Speed, Mix |
| `sx_warp_dream` | S_WarpDream | Amplitude, Frequency, Speed, Mix |
| `sx_warp_pulse` | S_WarpPulse | Center X/Y, Pulse Speed, Ring Width, Amplitude, Mix |
| `sx_warp_slitscan` | S_SlitScan | Stretch, Bands, Speed, Mix |
| `sx_liquify_pull` | BCC Liquify Pull | Center X/Y, Radius, Strength, Mix |
| `sx_warp_tears` | S_Tears | Tear Shift, Tear Bands, Change Speed, Tear Density, Seed, Mix |
| `sx_warp_mirror4` | S_Mirror Warp | Blend, Axis (3 modos), Mix |
| `sx_warp_breathe` | S_Breathe | Depth, Rate, Mix |
| `sx_warp_jitter` | S_Jitter | Jitter %, Rate, Seed, Mix |

### Color (16)
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_levels_pro` | S_Levels | In Black/White, Gamma, Out Black/White, Mix |
| `sx_curves_filmic` | S_Curves Filmic | Contrast, Pivot, Shadows Lift, Highlights, Mix |
| `sx_vibrance_pro` | S_Vibrance | Vibrance, Mix |
| `sx_bleach_bypass` | S_Bleach Bypass | Amount, Mix |
| `sx_cross_process` | S_CrossProcess | Strength, Mix |
| `sx_white_balance` | S_WhiteBalance | Temperature, Tint, Mix |
| `sx_channel_swap` | S_ChannelSwap | Swizzle (6 combinaciones), Mix |
| `sx_thermal_cam` | S_Thermal | Amount, Mix |
| `sx_infrared_look` | S_Infrared | Amount, IR Glow, Mix |
| `sx_teal_orange` | S_Teal & Orange Pro | Strength, Balance, Vibrance, Mix |
| `sx_cine_contrast` | S_CineContrast | Contrast, Shoulder, Toe, Mix |
| `sx_film_fade` | S_FilmFade | Fade, Mix |
| `sx_split_tone_pro` | S_SplitTone Pro | Hi Hue/Sat, Shadow Hue/Sat, Balance, Mix |
| `sx_tritone_pro` | S_Tritone | Shadow/Mid/Highlight Hue+Sat, Mix |
| `sx_hue_gradient` | S_HueGradient | Angle, Hue Start/End, Center X/Y, Mix |
| `sx_color_quantize` | S_ColorQuantize | Levels, Dither, Mix |

### Keys / Matte (7) — categoría `stylize`
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_luma_key_pro` | S_LumaKey Pro | Threshold, Softness, Invert (2 modos), Clip Black/White, Mix |
| `sx_linear_color_key` | S_LinearColorKey | Key Hue/Sat, Tolerance, Edge Softness, Invert, Mix |
| `sx_chroma_advanced` | S_ChromaKey Advanced | Key Hue, Screen Gain, Softness, Spill Suppression, Mix |
| `sx_spill_suppress` | S_SpillSuppress | Suppression, Mix |
| `sx_matte_choker` | S_MatteChoker | Choke px, Mix (6 pases: extract + close + smooth + reapply) |
| `sx_edge_feather` | S_EdgeFeather | Feather Low/High, Mix |
| `sx_garbage_matte` | S_GarbageMatte | Left/Right/Top/Bottom %, Feather, Mix |

### Generate / Simulate (9)
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_rain_pro` | BCC Rain Pro | Intensity, Angle, Speed, Drop Size, Blend (Add/Screen/Normal), Seed |
| `sx_snow_pro` | BCC Snow Pro | Intensity, Speed, Flake Size, Wobble, Blend, Seed |
| `sx_bubbles_pro` | CC Bubbles Pro | Intensity, Rise Speed, Bubble Size, Wobble, Blend, Seed |
| `sx_sparks_rise` | BCC Sparks | Intensity, Speed, Spark Size, Flicker, Hue, Blend, Seed |
| `sx_dust_motes` | S_DustMotes | Intensity, Drift Speed, Mote Size, Beam Mask, Blend, Seed |
| `sx_fireflies_glow` | S_Fireflies | Intensity, Wander Speed, Glow Size, Hue, Pulse, Blend, Seed |
| `sx_smoke_drift` | S_SmokeDrift | Intensity, Drift Speed, Scale, Coverage, Hue, Blend, Seed |
| `sx_clouds_pro` | S_Clouds Pro | Intensity, Speed, Scale, Coverage, Hue, Sat, Mix |
| `sx_shooting_stars` | S_ShootingStars | Intensity, Period, Angle, Streak Width, Blend, Seed |

### Stylize (12)
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_watercolor_pro` | S_Watercolor | Color Levels, Edge Darken, Paper Grain, Blotches, Mix |
| `sx_charcoal_pro` | BCC Charcoal Sketch | Edge Strength, Grain, Invert, Mix |
| `sx_comic_ink` | BCC Comic Ink | Color Levels, Ink Edges, Shadow Halftone, Mix |
| `sx_emboss_pro` | S_Emboss | Light Angle, Depth, Bias, Keep Color, Mix |
| `sx_newsprint` | S_Newsprint | Dot Pitch, Base Angle, Amount, Mix |
| `sx_pointillize_pro` | S_Pointillize | Dot Size, Dot Gap, Background (2 modos), Seed, Mix |
| `sx_grain_pro` | BCC Film Grain Pro | Grain Amount, Grain Size, Color Grain, Shadow Bias, Mix |
| `sx_dust_scratches` | BCC Dust & Scratches | Dust Density, Scratch Density, Change Speed, Seed, Mix |
| `sx_scanlines_pro` | BCC Scanline Pro | Spacing, Thickness, Depth, Roll Speed, Mix |
| `sx_led_wall` | S_LED Wall | LED Pitch, LED Brightness, Scan Speed, Mix |
| `sx_glass_tiles` | S_GlassTiles | Tile Size, Bevel, Refraction, Mix |
| `sx_frosted_glass` | S_FrostedGlass | Blur, Diffusion Noise, Edge Light, Mix (multi-pase) |

### Time (6)
| type | Nombre | Controles |
| --- | --- | --- |
| `sx_echo_trails` | S_Echo Trails | Decay, Offset X/Y, Echo Operator (3), Echo Hue/Tint, Strength — usa frame previo |
| `sx_echo_smear` | S_Echo Smear | Strength, Mode (Ghost/Retain/Melt) — usa frame previo |
| `sx_flicker_pro` | S_Flicker Pro | Flicker Amount, Speed, Seed, Mix |
| `sx_strobe_rgb` | BCC RGB Strobe | Rate, Mode (RGB/White/Invert), Depth, Mix |
| `sx_beat_pulse_pro` | BCC Beat Reactor Lite | BPM, Pulse Decay, Zoom Pulse, Brightness Pulse, RGB Split Pulse, Center |
| `sx_speed_pull` | S_SpeedPull | Center X/Y, Pull Strength, Samples, Mix |

### Transiciones (6) — categoría `stylize`
`sx_wipe_zigzag`, `sx_wipe_hexagon`, `sx_wipe_diamond`, `sx_wipe_spiral`, `sx_wipe_waves`, `sx_wipe_pinwheel` — mismo esquema de controles que los `S_Wipe*` existentes (Wipe Percent keyframable 0→100, Edge Softness, Center, Angle, Frequency, Border + color/glow de borde, Invert).

## Qué revisar (checklist)

1. **Tipos únicos y sin colisión**: verificado por script — 89 types, 0 colisiones con los ~200 types existentes del motor.
2. **Uniforms ↔ params**: verificado por script — cada `u_p_*` declarado tiene su param y viceversa (los params consumidos solo vía `radius` en pases de blur quedan cubiertos).
3. **GLSL ES 1.00**: solo `texture2D`, loops con bounds constantes (`break` en el patrón de samples), sin `switch`, sin bitwise. Los shaders compilan como programas independientes por pase (igual que fxpack).
4. **WebGL1**: targets RGBA8, `CLAMP_TO_EDGE`, pooling de FBOs (máx 32), history máx 12 entradas.
5. **Efectos `history: true`** (`sx_echo_trails`, `sx_echo_smear`) leen el frame anterior; en scrub/seek caen a passthrough (misma política que fxpack).
6. **Rendimiento**: los multi-pase bajan a 0.35–0.6 de resolución para el blur; ningún pase supera 32 taps. Con el cap `maxW*1.25` del compositor, el costo por efecto es comparable a los pro_ existentes.

## Limitaciones conocidas (para próximas oleadas)

- Efectos que necesitan **segunda imagen** (Displacement Map, Gradient Wipe con capa, Collage) requieren otro input en el runner: hoy usan `u_orig`/`u_aux` solo.
- Partículas: son **procedurales GPU** (no estado por partícula) — aproximación deliberada para mantener el presupuesto de rendimiento sin GPU dedicada.
- 3D real (CC Sphere, Ray-traced) fuera de alcance WebGL1 de una pasada.
- `sx_matte_choker` implementa "closing" (dilata+erosiona); el choke negativo real (erosiona solo) queda para la próxima oleada con orden de pases condicional.

## Licencias

Implementaciones GLSL originales escritas para AnimeStudio. Los nombres `S_*` / `BCC *` son referencias de compatibilidad; sin afiliación ni código de Boris FX / Adobe.
