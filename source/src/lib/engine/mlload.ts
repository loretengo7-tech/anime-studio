'use client'

/** Try WebGPU (fp16 only if the GPU has shader-f16), then WebGPU fp32, then WASM. */
export async function loadWithFallback<T>(load: (cfg: Record<string, unknown>) => Promise<T>, gpuDtype: unknown, gpu32Dtype: unknown, wasmDtype: unknown, onStatus?: (m: string) => void): Promise<T> {
  const errs: string[] = []
  type GPU = { requestAdapter(): Promise<{ features: Set<string> } | null> }
  const adapter = 'gpu' in navigator ? await (navigator as unknown as { gpu: GPU }).gpu.requestAdapter().catch(() => null) : null
  const tries: Record<string, unknown>[] = []
  if (adapter) {
    if (adapter.features?.has?.('shader-f16')) tries.push({ device: 'webgpu', dtype: gpuDtype })
    tries.push({ device: 'webgpu', dtype: gpu32Dtype })
  }
  tries.push({ device: 'wasm', dtype: wasmDtype })
  for (const cfg of tries) {
    try { onStatus?.(`Cargando modelo (${cfg.device === 'webgpu' ? 'GPU' : 'CPU'})…`); return await load(cfg) }
    catch (e) { errs.push(`${cfg.device}: ${e instanceof Error ? e.message : String(e)}`); console.warn('model load failed', cfg, e) }
  }
  throw new Error(errs.join(' | ').slice(0, 400))
}
