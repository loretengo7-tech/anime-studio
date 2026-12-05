/**
 * ANIME STUDIO — TWIXTOR PRO · Driver RIFE neuronal (app de PC)
 * =============================================================
 * Habla con rife-ncnn-vulkan (RIFE 4.6, el mismo motor que Flowframes) a través
 * del IPC nuevo `as:twixtor-rife` (ver desktop/twixtor-rife-main.cjs).
 *
 * Truco clave para tiempos ARBITRARIOS: rife-ncnn-vulkan con 2 frames de
 * entrada y `-n N` produce N cuadros equiespaciados entre A y B (incluyendo
 * ambos extremos). Pedimos grid+1 cuadros y elegimos el índice del frac que
 * necesitamos: interpolación neuronal en t arbitrario, UNA llamada por par.
 *
 * Requiere: app de PC (Electron) con build de CI que incluya resources/ai/rife
 * (ya lo empaca el CI según desktop/main.cjs) y GPU con Vulkan.
 * En móvil/web este driver no se usa: el módulo cae a flujo óptico GPU.
 */

/** Contrato del puente (preload.cjs): window.animeStudioDesktop.twixtorRife */
export interface RifePairRequest {
  /** PNG dataURL de los dos frames de trabajo (mismo tamaño). */
  frameA: string
  frameB: string
  /** Índices pedidos en la grilla 0..grid (0 = A, grid = B). */
  quants: number[]
  /** In-betweens por par (grid 8 → -n 9). */
  grid: number
  /** Modelo RIFE (default rife-v4.6, el que empaca el CI). */
  model?: string
}

export interface RifePairResponse {
  ok: boolean
  /** Índice de grilla → PNG dataURL. */
  frames: Record<number, string>
  error?: string
}

interface DesktopBridge {
  aiTools?: () => Promise<{ esrgan: boolean; rife: boolean }>
  twixtorRife?: (payload: RifePairRequest) => Promise<RifePairResponse>
}

function bridge(): DesktopBridge | null {
  const w = window as unknown as { animeStudioDesktop?: DesktopBridge }
  return w.animeStudioDesktop ?? null
}

/** ¿RIFE está disponible en esta build? (solo app de PC con Vulkan) */
export async function rifeAvailable(): Promise<boolean> {
  const api = bridge()
  if (!api?.aiTools || !api.twixtorRife) return false
  try {
    const t = await api.aiTools()
    return !!t.rife
  } catch { return false }
}

async function canvasToPngDataUrl(c: HTMLCanvasElement): Promise<string> {
  // toBlob → base64 (async, evita el dataURL síncrono gigante en el hilo UI)
  return new Promise((resolve, reject) => {
    c.toBlob(b => {
      if (!b) { reject(new Error('toBlob falló')); return }
      const r = new FileReader()
      r.onload = () => resolve(String(r.result))
      r.onerror = () => reject(r.error)
      r.readAsDataURL(b)
    }, 'image/png')
  })
}

async function dataUrlToCanvas(url: string): Promise<HTMLCanvasElement> {
  const img = new Image()
  await new Promise<void>((res, rej) => {
    img.onload = () => res()
    img.onerror = () => rej(new Error('PNG de RIFE inválido'))
    img.src = url
  })
  const c = document.createElement('canvas')
  c.width = img.naturalWidth; c.height = img.naturalHeight
  c.getContext('2d')!.drawImage(img, 0, 0)
  return c
}

/**
 * Interpola UN par de frames con RIFE y devuelve los cuadros pedidos.
 * `quants` son índices de grilla: quant = frac * grid (0..grid).
 * Una sola ejecución de rife-ncnn-vulkan por par (rápido: 2 frames).
 */
export async function rifeSynthPair(
  frameA: HTMLCanvasElement,
  frameB: HTMLCanvasElement,
  quants: number[],
  grid = 8,
  model?: string,
): Promise<Map<number, HTMLCanvasElement>> {
  const api = bridge()
  if (!api?.twixtorRife) throw new Error('RIFE solo disponible en la app de PC (desktop)')
  const g = Math.max(1, Math.round(grid))
  const res = await api.twixtorRife({
    frameA: await canvasToPngDataUrl(frameA),
    frameB: await canvasToPngDataUrl(frameB),
    quants: quants.map(q => Math.max(1, Math.min(g - 1, Math.round(q)))),
    grid: g,
    model,
  })
  if (!res.ok) throw new Error(res.error || 'rife-ncnn-vulkan falló')
  const out = new Map<number, HTMLCanvasElement>()
  for (const [k, url] of Object.entries(res.frames)) {
    out.set(Number(k), await dataUrlToCanvas(url))
  }
  return out
}
