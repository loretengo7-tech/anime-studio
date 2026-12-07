/**
 * ANIME STUDIO — Plantilla IA v2 · color por ESCENA
 *
 * Copy CC global igualaba TODO el clip a la media del edit entero, y solo para
 * staff. La gradación de un edit cambia por escena (el drop más saturado y
 * contrastado, el outro lavado, el intro desaturado). Este módulo mide el
 * color de cada escena del template desde sus propios frames JPEG (los
 * start/mid/end que analyzeReference ya captura) y produce las mismas
 * estadísticas ColorStats que usa matchColorEffects de directReplace, así que
 * el match por escena sale con los efectos estándar (exposure / contrast /
 * saturation / color_balance).
 *
 * Corre en el navegador/Electron: ~3 decodificaciones chicas (48 px) por
 * escena, cacheado por asset. Los frames quemados por un flash se descartan
 * contra la mediana antes de promediar.
 */
import type { EditAnalysis } from '../editTemplate'
import type { ColorStats } from '../directReplace'

interface Acc { n: number; l: number; l2: number; s: number; r: number; g: number; b: number }
const newAcc = (): Acc => ({ n: 0, l: 0, l2: 0, s: 0, r: 0, g: 0, b: 0 })

function accumulate(px: Uint8ClampedArray, acc: Acc): void {
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
    acc.n++; acc.l += l; acc.l2 += l * l; acc.s += mx > 0 ? (mx - mn) / mx : 0
    acc.r += r - l; acc.g += g - l; acc.b += b - l
  }
}
function finish(acc: Acc): ColorStats {
  const n = Math.max(1, acc.n), l = acc.l / n
  return { luma: l, std: Math.sqrt(Math.max(0, acc.l2 / n - l * l)), sat: acc.s / n, cast: [acc.r / n, acc.g / n, acc.b / n] }
}

function median(a: number[]): number {
  if (!a.length) return 0
  const s = [...a].sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)]
}

/** Color medio de 1..3 JPEGs base64 (descarta frames de flash: luma > mediana + 0.25). */
export async function jpegColorStats(jpegs: string[]): Promise<ColorStats | null> {
  const parts: { acc: Acc; luma: number }[] = []
  for (const j of jpegs.slice(0, 3)) {
    try {
      const blob = await (await fetch(`data:image/jpeg;base64,${j}`)).blob()
      const bmp = await createImageBitmap(blob)
      const w = 48, h = Math.max(8, Math.round(48 * bmp.height / Math.max(1, bmp.width)))
      const c = document.createElement('canvas'); c.width = w; c.height = h
      const ctx = c.getContext('2d', { willReadFrequently: true })
      if (!ctx) { bmp.close?.(); continue }
      ctx.drawImage(bmp, 0, 0, w, h)
      const acc = newAcc()
      accumulate(ctx.getImageData(0, 0, w, h).data, acc)
      parts.push({ acc, luma: acc.l / Math.max(1, acc.n) })
      bmp.close?.()
    } catch { /* jpeg roto: se ignora */ }
  }
  if (!parts.length) return null
  const med = median(parts.map(p => p.luma))
  const keep = parts.filter(p => p.luma <= med + 0.25)
  const use = keep.length ? keep : parts
  const all = newAcc()
  for (const p of use) { all.n += p.acc.n; all.l += p.acc.l; all.l2 += p.acc.l2; all.s += p.acc.s; all.r += p.acc.r; all.g += p.acc.g; all.b += p.acc.b }
  return finish(all)
}

const CACHE = new Map<string, Promise<(ColorStats | null)[]>>()

/** Color por escena para todo el template (cacheado por asset + duración + nº de escenas). */
export function sceneColorsAll(a: EditAnalysis): Promise<(ColorStats | null)[]> {
  const key = `${a.assetId}:${a.duration.toFixed(2)}:${a.segments.length}`
  let p = CACHE.get(key)
  if (!p) {
    p = (async () => {
      const out: (ColorStats | null)[] = []
      for (let k = 0; k < a.segments.length; k++) {
        const js = (a.frames ?? []).filter(f => f.seg === k).map(f => f.jpeg)
        out.push(js.length ? await jpegColorStats(js) : null)
      }
      return out
    })()
    CACHE.set(key, p)
  }
  return p
}
