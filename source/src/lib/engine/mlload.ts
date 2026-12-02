'use client'

/** Try WebGPU (fp16 only if the GPU has shader-f16), then WebGPU fp32, then WASM. */
export async function loadWithFallback<T>(load: (cfg: Record<string, unknown>) => Promise<T>, gpuDtype: unknown, gpu32Dtype: unknown, wasmDtype: unknown, onStatus?: (m: string) => void): Promise<T> {
  const errs: string[] = []
  type GPU = { requestAdapter(): Promise<{ features: Set<string>; limits?: { maxStorageBuffersPerShaderStage?: number } } | null> }
  let adapter = 'gpu' in navigator && !gpuBlocked() ? await (navigator as unknown as { gpu: GPU }).gpu.requestAdapter().catch(() => null) : null
  // the segmentation models need ≥ 11 storage buffers per shader stage; many laptop GPUs expose only 8-10
  if (adapter && (adapter.limits?.maxStorageBuffersPerShaderStage ?? 8) < 12) adapter = null
  const tries: Record<string, unknown>[] = []
  if (adapter) {
    if (adapter.features?.has?.('shader-f16')) tries.push({ device: 'webgpu', dtype: gpuDtype })
    tries.push({ device: 'webgpu', dtype: gpu32Dtype })
  }
  tries.push({ device: 'wasm', dtype: wasmDtype })
  // second CPU try: plain fp32 files (some models have no quantized variant; flaky downloads get a retry)
  if (JSON.stringify(wasmDtype) !== JSON.stringify(gpu32Dtype)) tries.push({ device: 'wasm', dtype: gpu32Dtype })
  else tries.push({ device: 'wasm', dtype: wasmDtype })
  for (const cfg of tries) {
    try { onStatus?.(`Cargando modelo (${cfg.device === 'webgpu' ? 'GPU' : 'CPU'})…`); return await load(cfg) }
    catch (e) { errs.push(`${cfg.device}: ${e instanceof Error ? e.message : String(e)}`); console.warn('model load failed', cfg, e) }
  }
  throw new Error(errs.join(' | ').slice(0, 400))
}

const GPU_KEY = 'as-ml-gpu-blocked'
export function gpuBlocked(): boolean { try { return localStorage.getItem(GPU_KEY) === '1' } catch { return false } }
/** Remember that this machine's GPU can't run the ML models (e.g. storage-buffer limit). */
export function blockGpu() { try { localStorage.setItem(GPU_KEY, '1') } catch { /* ignore */ } }
