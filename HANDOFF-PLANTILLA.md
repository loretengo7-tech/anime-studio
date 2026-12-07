# Plantilla IA — estado y pendientes (handoff)

Rama de trabajo: `claude/v26-review` (main = v0.42.0). Lanzamiento: 2026-12-27.
Respuestas cortas, en español. Subir a main solo cuando el usuario lo pida.

## Flujo actual (src/components/editor/AITemplatesPanel.tsx)
analyze (editTemplate.ts) → requestTemplate → directReplace (cortes, tramo del clip, velocidad/Twixtor por escena, color por escena `v2/sceneColor`, encuadre solo escala: `track:false`) → `claudeEdit` (lib/ai/claudeEditor.ts: Gemini mira el video completo → la IA arma con las operaciones del asistente (aiTools) viendo hojas de cuadros por escena → 2 rondas comparando su render) → matchTemplate (calibración numérica, maxIter 4; color: luma/contraste/sat, el tinte queda para Copy CC).

Servidor IA: Cloudflare worker `source/cloudflare-ai` (Claude → keys extra → z.ai GLM → Gemini; `provider:'gemini'` fuerza Gemini para video). Límite 60 pedidos/min.

## Problemas pendientes (prueba 7, puntaje 75.2)
1. Barra negra arriba al inicio: un movimiento de cámara/shake desplaza el clip sin agrandarlo (cover). Asegurar escala de cobertura después de los ops de cámara.
2. Primera escena gris y con grano: el color por escena o un efecto (grano/halftone) se pasa. Limitar intensidad.
3. Clips mal cortados: el tramo elegido (`v2/windowPick`) no corresponde a la acción de la escena.
4. Movimientos de cámara que no tienen nada que ver con la referencia.
5. Halftone: usar `pro_halftone` sutil, no `halftone` (manga B/N).
6. Verificar que Gemini realmente devuelve la descripción (falla en silencio).
7. Punto 6 del plan: marcar en la UI las escenas flojas con sugerencias.

## Ideas acordadas
- Base PRIVADA de edits de amigos editores (.aep + .mp4 exportado) para buscar escenas parecidas y copiar efectos/valores reales. Oculta a usuarios. Pedir permiso escrito.
- Datos sintéticos generados por la app; registrar correcciones de usuarios (con consentimiento).
- Precios acordados: Básico 25 USD (20 plantillas, 150 msj), Full 45 USD (35 plantillas, 500 msj), modelo Sonnet. Falta aplicarlo en web, límites en BD y cobro.

## Prueba local
Página `src/app/aitest` (no se sube) + runner Playwright; cuenta temporal de prueba. Se pierden al cerrar el contenedor: rehacer si hace falta.
