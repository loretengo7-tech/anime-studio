/**
 * TWIXTOR PRO · IPC para RIFE neuronal — ANIME STUDIO desktop (main.cjs)
 * ======================================================================
 * Archivo NUEVO (no pisa nada). En desktop/main.cjs se conecta con UNA línea
 * al final del archivo (las function declarations hoistean, así que aiTools y
 * runTool están en scope):
 *
 *   require('./twixtor-rife-main.cjs').register({ aiTools, runTool })
 *
 * (opcionalmente con --revert vía scripts/apply-twixtor-pro.mjs)
 *
 * Contrato (render → main):
 *   payload = {
 *     frameA: dataURL PNG, frameB: dataURL PNG,   // frames de trabajo, mismo tamaño
 *     quants: [1,3,5],                            // índices de grilla pedidos (0..grid)
 *     grid: 8,                                    // in-betweens por par → -n grid+1
 *     model?: ruta alternativa al modelo          // default resources/ai/rife/rife-v4.6
 *   }
 *   respuesta = { ok: true, frames: { [quant]: dataURL PNG } }  |  { ok: false, error }
 *
 * Cómo funciona: rife-ncnn-vulkan con UNA carpeta de entrada que contiene 2
 * PNG y `-n (grid+1)` produce grid+1 cuadros equiespaciados entre A y B
 * (el 0 es A y el grid es B). Se copian los índices pedidos como dataURL.
 * Una ejecución por par = rápido (~100-300 ms por par en GPU).
 */

const { ipcMain } = require('electron')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { spawn } = require('child_process')

function dataUrlToBuffer(dataUrl) {
  const m = /^data:image\/png;base64,(.+)$/.exec(String(dataUrl || ''))
  if (!m) throw new Error('dataURL PNG inválido')
  return Buffer.from(m[1], 'base64')
}

function bufferToDataUrl(buf) {
  return 'data:image/png;base64,' + buf.toString('base64')
}

/** Versión mínima de runTool, por si el main.cjs no pasa la suya. */
function minimalRunTool(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd: opts.cwd || path.dirname(bin) })
    let err = ''
    p.stderr.on('data', d => { err += d })
    p.on('close', code => code === 0 ? resolve() : reject(new Error(err.slice(-400) || `exit ${code}`)))
    p.on('error', reject)
  })
}

/** Localiza rife-ncnn-vulkan como lo hace aiTools() de main.cjs (fallback). */
function minimalAiTools() {
  const ext = process.platform === 'win32' ? '.exe' : ''
  const d = path.join(process.resourcesPath || path.join(__dirname, '..', 'resources'), 'ai')
  const rife = path.join(d, 'rife', 'rife-ncnn-vulkan' + ext)
  return {
    rife: fs.existsSync(rife) ? rife : null,
    rifeModel: path.join(d, 'rife', 'rife-v4.6'),
  }
}

function register(deps = {}) {
  if (register._done) return
  register._done = true
  const aiTools = deps.aiTools || minimalAiTools
  const runTool = deps.runTool || minimalRunTool
  ipcMain.handle('as:twixtor-rife', async (_e, payload) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-twixtor-'))
    try {
      const t = aiTools()
      if (!t.rife) return { ok: false, error: 'RIFE no está en esta build (resources/ai/rife)' }
      const grid = Math.max(1, Math.min(32, Math.round(payload.grid || 8)))
      const n = grid + 1
      const inDir = path.join(dir, 'in'); fs.mkdirSync(inDir)
      const outDir = path.join(dir, 'out'); fs.mkdirSync(outDir)
      fs.writeFileSync(path.join(inDir, '000000_00.png'), dataUrlToBuffer(payload.frameA))
      fs.writeFileSync(path.join(inDir, '000000_01.png'), dataUrlToBuffer(payload.frameB))
      const model = payload.model || t.rifeModel
      // mismo patrón que el Video Lab: -i dir -o dir -m model -n frames -f fmt
      await runTool(t.rife, ['-i', inDir, '-o', outDir, '-m', model, '-n', String(n), '-f', '%08d.png'],
        { cwd: path.dirname(t.rife) })
      // Mapeo robusto: algunos builds devuelven N cuadros (0..N-1) y otros N-1.
      // Se ordenan los PNG de salida y cada uno recibe t = k/(count-1); el quant
      // pedido se resuelve al cuadro más cercano en t (0 = A, grid = B).
      const outs = fs.readdirSync(outDir).filter(f => f.endsWith('.png')).sort()
      if (!outs.length) return { ok: false, error: 'RIFE no devolvió frames' }
      const frames = {}
      for (const q of payload.quants || []) {
        const idx = Math.max(0, Math.min(grid, Math.round(q)))
        const tIdx = outs.length > 1
          ? Math.round((idx / grid) * (outs.length - 1))
          : 0
        const f = path.join(outDir, outs[Math.max(0, Math.min(outs.length - 1, tIdx))])
        frames[idx] = bufferToDataUrl(fs.readFileSync(f))
      }
      return { ok: true, frames }
    } catch (err) {
      return { ok: false, error: `${err.message} — RIFE necesita GPU con Vulkan (drivers al día)` }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
}

module.exports = { register }
