/**
 * ANIME STUDIO — Plantilla IA v2 · elección de ventana por TEMPO
 *
 * La elección vieja tomaba la ventana de mayor energía del clip para planos de
 * acción y la de menor para planos tranquilos. Eso ignora CUÁNTO se mueve la
 * referencia: un plano de acción del template con energía 3× la mediana del
 * edit debe recibir una ventana del clip que también esté ~3× por encima de la
 * mediana del clip, no "la más rápida que haya" (si no, todo el edit se
 * aplana a la misma intensidad de movimiento). Se elige la ventana que
 * minimiza el error log del tempo relativo:
 *   ln(energía ventana / mediana clip)  ≈  ln(energía escena / mediana template)
 */
import type { EditAnalysis } from '../editTemplate'

export function medianArr(a: number[]): number {
  if (!a.length) return 0
  const s = [...a].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)]
}

/** Energía relativa de la escena k del template (energía de la escena / mediana del edit). */
export function refEnergyNorm(a: EditAnalysis, k: number): number {
  const ms = a.segments.map(s => s.motion)
  const med = medianArr(ms) || 1
  return Math.min(20, Math.max(0.05, (a.segments[k]?.motion ?? med) / med))
}

/**
 * Mejor in-point de la fuente para una ventana de srcLen segundos.
 * p = perfil del clip (energy por muestra, cada step s); refNorm = tempo
 * objetivo (refEnergyNorm); taken = ventanas ya usadas por otras escenas del
 * mismo asset (se penalizan igual que la lógica vieja).
 */
export function pickWindow(
  p: { energy: number[]; step: number; duration: number },
  srcLen: number,
  refNorm: number,
  taken: [number, number][],
): number {
  const wN = Math.max(1, Math.round(srcLen / Math.max(1e-3, p.step)))
  const eMed = Math.max(1e-6, medianArr(p.energy))
  let best = 0, bestScore = -Infinity
  for (let i = 0; i + wN <= Math.max(wN, p.energy.length); i++) {
    const t0 = i * p.step
    if (t0 + srcLen > (p.duration || srcLen) + 1e-3) break
    let e = 0
    for (let j = i; j < Math.min(p.energy.length, i + wN); j++) e += p.energy[j]
    e /= wN
    let score = -Math.abs(Math.log(e / eMed + 1e-9) - Math.log(Math.max(1e-9, refNorm)))
    if (taken.some(([x0, x1]) => t0 < x1 && t0 + srcLen > x0)) score -= 1e6
    if (score > bestScore) { bestScore = score; best = t0 }
  }
  return +best.toFixed(3)
}
