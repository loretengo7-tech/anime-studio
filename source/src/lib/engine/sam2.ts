'use client'
/**
 * SAM 2.1 (hiera-tiny, ONNX) segmentation for the roto brush.
 * WebGPU when available (fp16), otherwise WASM (quantized). The model (~40-150 MB)
 * downloads once from Hugging Face and stays in the browser cache.
 */
type Prompt = { pos: { x: number; y: number }[]; neg?: { x: number; y: number }[]; box?: [number, number, number, number] | null }
let forceCpu = typeof window !== 'undefined' && gpuBlocked() // set when the GPU can't run the model (e.g. storage-buffer limit)
let loadP: Promise<{ model: any; processor: any; RawImage: any }> | null = null // eslint-disable-line @typescript-eslint/no-explicit-any
import { loadWithFallback, gpuBlocked, blockGpu, freeTensors, isOOM } from './mlload'
const ID = 'onnx-community/sam2.1-hiera-tiny-ONNX'
const BP = process.env.NEXT_PUBLIC_BASE_PATH || ''

export function loadSam2(onProgress?: (p: number) => void) {
  if (!loadP) {
    loadP = (async () => {
      const tf = await import('@huggingface/transformers')
      tf.env.allowLocalModels = false // app:// answers unknown paths with index.html → would be parsed as the model config
      const base = new URL(`${BP}/ort/`, window.location.href).href
      const onnx = tf.env.backends.onnx as { wasm?: { wasmPaths?: unknown } }
      if (onnx.wasm) onnx.wasm.wasmPaths = { mjs: base + 'ort-wasm-simd-threaded.asyncify.mjs', wasm: base + 'ort-wasm-simd-threaded.asyncify.wasm' }
      const files = new Map<string, number>()
      const progress_callback = (e: { status?: string; file?: string; progress?: number }) => {
        if (e.status === 'progress' && e.file) { files.set(e.file, (e.progress ?? 0) / 100); onProgress?.([...files.values()].reduce((a, b) => a + b, 0) / Math.max(2, files.size)) }
      }
      const model = await loadWithFallback(cfg => tf.Sam2Model.from_pretrained(ID, { ...cfg, progress_callback } as never),
        { vision_encoder: 'fp16', prompt_encoder_mask_decoder: 'fp32' }, { vision_encoder: 'fp32', prompt_encoder_mask_decoder: 'fp32' }, { vision_encoder: 'quantized', prompt_encoder_mask_decoder: 'fp32' })
      const processor = await tf.AutoProcessor.from_pretrained(ID)
      return { model, processor, RawImage: tf.RawImage }
    })()
    loadP.catch(() => { loadP = null })
  }
  return loadP
}

/** Segment one frame. Coordinates normalized 0..1. Returns a w×h 0-255 mask + its centroid/bbox. */
export async function sam2Segment(cv: HTMLCanvasElement, pr: Prompt) {
  try { return await sam2SegmentOnce(cv, pr) } catch (e) {
    if (isOOM(e)) {
      // heap exhausted: reload the model (frees its memory) and retry once
      try { const m = (await loadP)?.model as { dispose?: () => Promise<void> } | undefined; await m?.dispose?.() } catch { /* */ }
      loadP = null
      return await sam2SegmentOnce(cv, pr)
    }
    if (forceCpu) throw e
    console.warn('SAM2 GPU run failed → CPU', e)
    forceCpu = true; loadP = null; blockGpu()
    return await sam2SegmentOnce(cv, pr)
  }
}
async function sam2SegmentOnce(cv: HTMLCanvasElement, pr: Prompt) {
  const { model, processor, RawImage } = await loadSam2()
  const W = cv.width, H = cv.height
  const img = RawImage.fromCanvas(cv)
  const pts = [...pr.pos.map(p => [p.x * W, p.y * H]), ...(pr.neg ?? []).map(p => [p.x * W, p.y * H])]
  const labels = [...pr.pos.map(() => 1), ...(pr.neg ?? []).map(() => 0)]
  const opts: Record<string, unknown> = {}
  if (pts.length) { opts.input_points = [[pts]]; opts.input_labels = [[labels]] }
  if (pr.box) opts.input_boxes = [[[pr.box[0] * W, pr.box[1] * H, pr.box[2] * W, pr.box[3] * H]]]
  const inputs = await processor(img, opts)
  const out = await model(inputs)
  const masks = await processor.post_process_masks(out.pred_masks, inputs.original_sizes, inputs.reshaped_input_sizes, { binarize: false })
  const scores: number[] = Array.from(out.iou_scores.data as Float32Array)
  const best = scores.indexOf(Math.max(...scores))
  freeTensors(inputs, out)
  const m = masks[0] // [1, 3, H, W] logits
  const plane = W * H
  const data = m.data as Float32Array
  const mask = new Uint8Array(plane)
  let sx = 0, sy = 0, area = 0, x0 = W, y0 = H, x1 = 0, y1 = 0
  for (let i = 0; i < plane; i++) {
    const v = data[best * plane + i]
    const a = 1 / (1 + Math.exp(-v * 2)) // soft edge from logits
    const b = Math.round(a * 255)
    mask[i] = b
    if (b > 127) { const x = i % W, y = (i / W) | 0; sx += x; sy += y; area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
  }
  // the tracked point must lie INSIDE the mask (a centroid of a bent pose can fall outside)
  let inside: { x: number; y: number } | null = null
  if (area) {
    const cx = sx / area, cy = sy / area
    if (mask[(Math.round(cy) * W + Math.round(cx))] > 127) inside = { x: cx / W, y: cy / H }
    else { let bd = Infinity; for (let i = 0; i < plane; i += 3) if (mask[i] > 200) { const x = i % W, y = (i / W) | 0, d = (x - cx) ** 2 + (y - cy) ** 2; if (d < bd) { bd = d; inside = { x: x / W, y: y / H } } } }
  }
  return {
    mask, area,
    centroid: inside,
    box: area ? [x0 / W, y0 / H, x1 / W, y1 / H] as [number, number, number, number] : null,
  }
}
