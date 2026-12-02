'use client'
/**
 * BiRefNet-lite (MIT) — high-resolution AI matting, frame by frame.
 * Soft alpha with hair-level detail. WebGPU fp16 (~115 MB) or WASM fp32 (~224 MB, slow).
 */
let forceCpu = typeof window !== 'undefined' && gpuBlocked() // set when the GPU can't run the model (e.g. storage-buffer limit)
let loadP: Promise<{ model: any; processor: any; RawImage: any; input: string; output: string }> | null = null // eslint-disable-line @typescript-eslint/no-explicit-any
import { loadWithFallback, gpuBlocked, blockGpu, freeTensors, isOOM } from './mlload'
let small = false // after an out-of-memory: run the matte at 512 px
const ID = 'onnx-community/BiRefNet_lite-ONNX'
const BP = process.env.NEXT_PUBLIC_BASE_PATH || ''

export function loadBiRefNet(onProgress?: (p: number) => void) {
  if (!loadP) {
    loadP = (async () => {
      const tf = await import('@huggingface/transformers')
      tf.env.allowLocalModels = false // app:// answers unknown paths with index.html → would be parsed as the model config
      const base = new URL(`${BP}/ort/`, window.location.href).href
      const onnx = tf.env.backends.onnx as { wasm?: { wasmPaths?: unknown } }
      if (onnx.wasm) onnx.wasm.wasmPaths = { mjs: base + 'ort-wasm-simd-threaded.asyncify.mjs', wasm: base + 'ort-wasm-simd-threaded.asyncify.wasm' }
      const files = new Map<string, number>()
      const progress_callback = (e: { status?: string; file?: string; progress?: number }) => {
        if (e.status === 'progress' && e.file) { files.set(e.file, (e.progress ?? 0) / 100); onProgress?.([...files.values()].reduce((a, b) => a + b, 0) / Math.max(1, files.size)) }
      }
      const model = await loadWithFallback(cfg => tf.AutoModel.from_pretrained(ID, { ...cfg, progress_callback } as never), 'fp16', 'fp32', 'fp32')
      const processor = await tf.AutoProcessor.from_pretrained(ID)
      const sess = (model as unknown as { sessions: Record<string, { inputNames: string[]; outputNames: string[] }> }).sessions
      const s0 = Object.values(sess)[0]
      return { model, processor, RawImage: tf.RawImage, input: s0.inputNames[0], output: s0.outputNames[0] }
    })()
    loadP.catch(() => { loadP = null })
  }
  return loadP
}

/** Soft alpha (0-255) at the canvas size. */
export async function birefnetMatte(cv: HTMLCanvasElement): Promise<Uint8Array> {
  try { return await birefnetMatteOnce(cv) } catch (e) {
    if (isOOM(e) && !small) {
      // memory exhausted: drop the session (frees its heap) and continue at half resolution
      console.warn('BiRefNet out of memory → reload at 512 px', e)
      try { const m = (await loadP)?.model as { dispose?: () => Promise<void> } | undefined; await m?.dispose?.() } catch { /* */ }
      small = true; loadP = null
      return await birefnetMatteOnce(cv)
    }
    if (forceCpu) throw e
    console.warn('BiRefNet GPU run failed → CPU', e)
    forceCpu = true; loadP = null; blockGpu()
    return await birefnetMatteOnce(cv)
  }
}
async function birefnetMatteOnce(cv: HTMLCanvasElement): Promise<Uint8Array> {
  const { model, processor, RawImage, input, output } = await loadBiRefNet()
  let src = cv
  if (small || forceCpu) {
    // CPU (WASM) has a 4 GB heap: feed a smaller frame (the processor still resizes to the model size)
    const k = Math.min(1, (small ? 512 : 1024) / Math.max(cv.width, cv.height))
    if (k < 1) { src = document.createElement('canvas'); src.width = Math.round(cv.width * k); src.height = Math.round(cv.height * k); src.getContext('2d')!.drawImage(cv, 0, 0, src.width, src.height) }
  }
  const proc = processor as { image_processor?: { size?: unknown } }
  if (small && proc.image_processor) proc.image_processor.size = { width: 512, height: 512 }
  const inp = await processor(RawImage.fromCanvas(src))
  const out = await model({ [input]: inp.pixel_values })
  const t1 = out[output][0], t2 = t1.sigmoid(), t3 = t2.mul(255), t4 = t3.to('uint8')
  const m = await RawImage.fromTensor(t4).resize(cv.width, cv.height)
  freeTensors(inp, out, t1, t2, t3, t4)
  return new Uint8Array(m.data.buffer, m.data.byteOffset, cv.width * cv.height)
}

/**
 * Remove stains and holes: keep only the blobs that belong to the subject
 * (≥ 3% of the largest, and overlapping the guide mask when given), fill small interior holes.
 */
export function cleanMatte(a: Uint8Array, w: number, h: number, guide?: Uint8Array | null) {
  const n = w * h
  const lab = new Int32Array(n).fill(-1)
  const sizes: number[] = [], hit: boolean[] = []
  const q = new Int32Array(n)
  for (let s = 0; s < n; s++) {
    if (a[s] <= 40 || lab[s] >= 0) continue
    const id = sizes.length; let qh = 0, qt = 0, size = 0, g = false
    q[qt++] = s; lab[s] = id
    while (qh < qt) {
      const i = q[qh++]; size++
      if (guide && guide[i] > 127) g = true
      const x = i % w
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]
      for (const j of nb) if (j >= 0 && j < n && lab[j] < 0 && a[j] > 40) { lab[j] = id; q[qt++] = j }
    }
    sizes.push(size); hit.push(g)
  }
  if (!sizes.length) return a
  const big = Math.max(...sizes.map((s, i) => (!guide || hit[i]) ? s : 0))
  const keep = sizes.map((s, i) => (!guide || hit[i]) && s >= big * 0.03)
  for (let i = 0; i < n; i++) if (lab[i] >= 0 && !keep[lab[i]]) a[i] = 0
  // holes: background regions not touching the border and small
  const bl = new Int32Array(n).fill(-1)
  for (let s = 0; s < n; s++) {
    if (a[s] > 40 || bl[s] >= 0) continue
    let qh = 0, qt = 0, border = false
    q[qt++] = s; bl[s] = 1
    while (qh < qt) {
      const i = q[qh++]; const x = i % w, y = (i / w) | 0
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]
      for (const j of nb) if (j >= 0 && j < n && bl[j] < 0 && a[j] <= 40) { bl[j] = 1; q[qt++] = j }
    }
    if (!border && qt < n * 0.004) for (let k = 0; k < qt; k++) a[q[k]] = 255
  }
  return a
}

/** Dilate a mask by r px (separable max) — used to gate the matte to the chosen subject. */
export function dilate(m: Uint8Array, w: number, h: number, r: number) {
  const t = new Uint8Array(m.length), o = new Uint8Array(m.length)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let v = 0; for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) if (m[y * w + k] > v) v = m[y * w + k]; t[y * w + x] = v }
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) { let v = 0; for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) if (t[k * w + x] > v) v = t[k * w + x]; o[y * w + x] = v }
  return o
}
