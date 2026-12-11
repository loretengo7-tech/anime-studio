/**
 * AnimeStudio Desktop — Electron shell for the AnimeStudio web editor.
 *
 * Why a desktop build: same editor, but
 *  - GPU acceleration is forced on (no blocklist), zero-copy video upload,
 *    no tab background throttling → steadier preview and RAM previews
 *  - bundled ffmpeg converts formats browsers can't decode (MKV/HEVC/AC3,
 *    AVI, ProRes…) and builds lightweight preview proxies fast
 *  - more memory for the RAM preview cache
 */
const { app, BrowserWindow, protocol, net, ipcMain, shell, session, dialog } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')

// ---------- crash log (so a window that "doesn't open" leaves a reason) ----------
let logFile = null
function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.map(x => (x && x.stack) || String(x)).join(' ')}\n`
  try { process.stdout.write(line) } catch { }
  try {
    if (!logFile) {
      const dir = path.join(app.getPath('userData'), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      logFile = path.join(dir, 'main.log')
      try { if (fs.statSync(logFile).size > 2e6) fs.rmSync(logFile) } catch { }
    }
    fs.appendFileSync(logFile, line)
  } catch { }
}
process.on('uncaughtException', e => {
  log('uncaughtException', e)
  try { dialog.showErrorBox('AnimeStudio', `Error al iniciar:\n${e && e.message}\n\nLog: ${logFile || ''}`) } catch { }
})
process.on('unhandledRejection', e => log('unhandledRejection', e))

// ---------- GPU mode ----------
// Safe mode = no forced GPU flags. It is used automatically when the GPU
// process crashes at startup (some drivers die with zero-copy / ignored
// blocklist), or with --safe-gpu.
const SAFE_FLAG = path.join(app.getPath('userData'), 'safe-gpu')
const safeGpu = process.argv.includes('--safe-gpu') || fs.existsSync(SAFE_FLAG)
if (!safeGpu) {
  app.commandLine.appendSwitch('ignore-gpu-blocklist')
  app.commandLine.appendSwitch('enable-gpu-rasterization')
  app.commandLine.appendSwitch('enable-zero-copy')
  app.commandLine.appendSwitch('force_high_performance_gpu')
  app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport,CanvasOopRasterization')
}
// after a GPU reset Chromium blocks WebGL for the page for good (viewer stays black until restart)
app.disableDomainBlockingFor3DAPIs()
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=8192')

// one window only: a 2nd launch (double click on the shortcut) focuses it
// instead of starting a second copy fighting over the same profile / GPU cache
if (!process.env.AS_SMOKE && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const w = BrowserWindow.getAllWindows()[0]
    if (w) { if (w.isMinimized()) w.restore(); w.show(); w.focus() }
  })
}

let gpuCrashes = 0
app.on('child-process-gone', (_e, d) => {
  log('child-process-gone', JSON.stringify(d))
  if (d.type === 'GPU' && !safeGpu && ++gpuCrashes >= 2) {
    try { fs.writeFileSync(SAFE_FLAG, '1') } catch { }
    log('GPU crashed twice — relaunching in safe GPU mode')
    app.relaunch({ args: [...process.argv.slice(1), '--safe-gpu'] })
    app.exit(0)
  }
})

const APP_DIR = path.join(__dirname, 'app')

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
])

function ffmpegPath() {
  try {
    const p = require('ffmpeg-static')
    return p ? p.replace('app.asar', 'app.asar.unpacked') : 'ffmpeg'
  } catch { return 'ffmpeg' }
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { windowsHide: true })
    let err = ''
    p.stderr.on('data', d => { err = (err + d.toString()).slice(-4000) })
    p.on('error', reject)
    p.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed (${code}): ${err.split('\n').slice(-4).join(' ')}`))))
  })
}

ipcMain.handle('as:transcode', async (_e, { name, data, preset }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animestudio-'))
  const safe = String(name || 'media').replace(/[^\w.-]+/g, '_')
  const input = path.join(dir, safe)
  const out = path.join(dir, safe.replace(/\.[^.]+$/, '') + (preset === 'proxy' ? '.proxy.mp4' : '.mp4'))
  fs.writeFileSync(input, Buffer.from(data))
  const common = ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-map', '0:v:0?', '-map', '0:a:0?', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']
  // Influx-style universal import: any format ffmpeg reads; keeps transparency
  // (ProRes 4444, QT Animation/PNG, VP9/VP8 alpha, GIF/APNG) by going to
  // VP9-with-alpha WebM (Chromium decodes the alpha), everything else → H.264.
  if (preset === 'influx') {
    const probeErr = await new Promise(res => {
      const p = spawn(ffmpegPath(), ['-hide_banner', '-i', input], { windowsHide: true })
      let err = ''
      p.stderr.on('data', d => { err += d.toString() })
      p.on('close', () => res(err)); p.on('error', () => res(err))
    })
    const info = String(probeErr || '')
    const vline = (info.match(/Stream #\S+.*Video: .*/) || [''])[0]
    const alpha = /yuva|rgba|argb|bgra|abgr|gbrap|ya8|ya16|pal8|qtrle|png|prores_?4444|ap4h|ap4x/i.test(vline) || /alpha_mode\s*:\s*1/i.test(info)
    const isGif = /\.(gif|apng)$/i.test(safe) || /Video: (gif|apng)/i.test(vline)
    const outA = path.join(dir, safe.replace(/\.[^.]+$/, '') + (alpha ? '.webm' : '.mp4'))
    const argsA = alpha
      ? ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-b:v', '0', '-crf', '18', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-c:a', 'libopus', '-b:a', '160k', outA]
      : ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-map', '0:v:0?', '-map', '0:a:0?', ...(isGif ? ['-vf', "scale='trunc(iw/2)*2':'trunc(ih/2)*2'"] : []), '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outA]
    try {
      await runFfmpeg(argsA)
      const buf = fs.readFileSync(outA)
      log('influx', safe, alpha ? 'alpha→webm' : '→mp4', vline.slice(0, 160))
      return { name: path.basename(outA), alpha, data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  // Platform final encode (HandBrake-style): H.264 High, CRF with a bitrate
  // ceiling, 2 s GOP, 48 kHz AAC — what TikTok/YouTube re-encode most gently
  const PLATFORM = {
    tiktok: { crf: 16, max: '25M', buf: '50M', level: '4.2' },
    tiktok4k: { crf: 17, max: '80M', buf: '160M', level: '5.2' },
    youtube: { crf: 16, max: '24M', buf: '48M', level: '4.2' },
    youtube4k: { crf: 17, max: '68M', buf: '136M', level: '5.2' },
  }
  if (PLATFORM[preset]) {
    const q = PLATFORM[preset]
    const outP = path.join(dir, safe.replace(/\.[^.]+$/, '') + '.final.mp4')
    const argsP = ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'libx264', '-preset', 'slow', '-profile:v', 'high', '-level:v', q.level, '-pix_fmt', 'yuv420p',
      '-crf', String(q.crf), '-maxrate', q.max, '-bufsize', q.buf, '-g', '120', '-bf', '2',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      '-c:a', 'aac', '-b:a', '320k', '-ar', '48000', '-movflags', '+faststart', outP]
    try {
      await runFfmpeg(argsP)
      const buf = fs.readFileSync(outP)
      return { name: path.basename(outP), data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  const args = preset === 'proxy'
    // proxy: ≤960 px, short GOP + fastdecode → instant scrubbing; frame rate preserved (up to 240)
    ? [...common, '-vf', "scale='min(960,iw)':-2", '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'fastdecode', '-g', '12', '-crf', '23', out]
    // compat: visually lossless H.264 the editor can decode
    : [...common, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', out]
  try {
    await runFfmpeg(args)
    const buf = fs.readFileSync(out)
    return { name: path.basename(out), data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- Video Lab (Topaz-style enhance + Flowframes-style interpolation) ----------
// ---------- neural tools (bundled by CI): Real-ESRGAN + RIFE, ncnn-vulkan builds ----------
function aiDir() { return app.isPackaged ? path.join(process.resourcesPath, 'ai') : path.join(__dirname, 'ai') }
function aiTools() {
  const d = aiDir(), ext = process.platform === 'win32' ? '.exe' : ''
  const exe = (dir, name) => { const f = path.join(d, dir, name + ext); return fs.existsSync(f) ? f : null }
  return {
    esrgan: exe('realesrgan', 'realesrgan-ncnn-vulkan'),
    esrganModels: path.join(d, 'realesrgan', 'models'),
    cugan: exe('realcugan', 'realcugan-ncnn-vulkan'),
    waifu2x: exe('waifu2x', 'waifu2x-ncnn-vulkan'),
    rife: exe('rife', 'rife-ncnn-vulkan'),
    rifeModel: path.join(d, 'rife', 'rife-v4.6'),
    rifeDir: path.join(d, 'rife'),
  }
}
/** RIFE versions shipped (Flowframes-style model picker); unknown names fall back to 4.6. */
const RIFE_MODELS = ['rife-v4.6', 'rife-v4', 'rife-v3.1', 'rife-anime', 'rife-UHD']
function rifeModelPath(t, name) {
  const n = RIFE_MODELS.includes(name) ? name : 'rife-v4.6'
  const p = path.join(t.rifeDir, n)
  return fs.existsSync(p) ? p : t.rifeModel
}
/**
 * Neural upscale command for a model id (Topaz-style model picker):
 *  Real-ESRGAN: realesr-animevideov3 (2/3/4×), realesrgan-x4plus-anime (4×), realesrgan-x4plus (4×, real footage)
 *  Real-CUGAN : cugan-se (2/3/4×), cugan-pro (2/3×), cugan-nose (2×) — noise -1 conservative / 0 none / 1-3 denoise
 *  waifu2x    : waifu2x-cunet (1/2/4×), waifu2x-anime (2/4×), waifu2x-photo (2/4×) — noise -1..3
 */
function upscaleCmd(t, nu, inDir, outDir) {
  const id = String(nu.model || 'realesr-animevideov3')
  const pick = (v, allowed, d) => (allowed.includes(v) ? v : d)
  const scale = Math.round(Number(nu.scale) || 2)
  const noise = Math.round(Number.isFinite(Number(nu.noise)) ? Number(nu.noise) : 0)
  if (id.startsWith('cugan')) {
    if (!t.cugan) throw new Error('Real-CUGAN is not bundled in this build')
    const dir = id === 'cugan-pro' ? 'models-pro' : id === 'cugan-nose' ? 'models-nose' : 'models-se'
    const sc = id === 'cugan-nose' ? 2 : pick(scale, id === 'cugan-pro' ? [2, 3] : [2, 3, 4], 2)
    const nz = id === 'cugan-nose' ? 0 : pick(noise, id === 'cugan-se' && sc === 2 ? [-1, 0, 1, 2, 3] : [-1, 0, 3], 0)
    return { exe: t.cugan, scale: sc, label: `Real-CUGAN ${id.slice(6).toUpperCase()} ${sc}×`, args: ['-i', inDir, '-o', outDir, '-n', String(nz), '-s', String(sc), '-m', path.join(path.dirname(t.cugan), dir), '-f', 'png'] }
  }
  if (id.startsWith('waifu2x')) {
    if (!t.waifu2x) throw new Error('waifu2x is not bundled in this build')
    const dir = id === 'waifu2x-anime' ? 'models-upconv_7_anime_style_art_rgb' : id === 'waifu2x-photo' ? 'models-upconv_7_photo' : 'models-cunet'
    const sc = pick(scale, id === 'waifu2x-cunet' ? [1, 2, 4] : [2, 4], 2)
    const nz = pick(noise, [-1, 0, 1, 2, 3], 0)
    return { exe: t.waifu2x, scale: sc, label: `waifu2x ${id.slice(8)} ${sc}×`, args: ['-i', inDir, '-o', outDir, '-n', String(nz), '-s', String(sc), '-m', path.join(path.dirname(t.waifu2x), dir), '-f', 'png'] }
  }
  if (!t.esrgan) throw new Error('Real-ESRGAN is not bundled in this build')
  const m = pick(id, ['realesr-animevideov3', 'realesrgan-x4plus-anime', 'realesrgan-x4plus'], /x4plus/.test(id) ? 'realesrgan-x4plus-anime' : 'realesr-animevideov3')
  const sc = m === 'realesr-animevideov3' ? pick(scale, [2, 3, 4], 2) : 4
  return { exe: t.esrgan, scale: sc, label: `Real-ESRGAN ${m} ${sc}×`, args: ['-i', inDir, '-o', outDir, '-n', m, '-s', String(sc), '-m', t.esrganModels, '-f', 'png'] }
}
ipcMain.handle('as:ai-tools', async () => {
  const t = aiTools()
  return { esrgan: !!t.esrgan, cugan: !!t.cugan, waifu2x: !!t.waifu2x, rife: !!t.rife, rifeModels: RIFE_MODELS.filter(m => fs.existsSync(path.join(t.rifeDir, m))) }
})

const labProcs = new Set()
let labCancelled = false
ipcMain.handle('as:videolab-cancel', async () => { labCancelled = true; for (const p of labProcs) { try { p.kill() } catch { } } return true })

/** Run a tool; resolves on exit 0. onLine gets stdout lines (ffmpeg -progress). */
function runTool(exe, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (labCancelled) return reject(new Error('Cancelled'))
    const p = spawn(exe, args, { windowsHide: true, cwd: opts.cwd })
    labProcs.add(p)
    let err = '', buf = ''
    p.stdout.on('data', d => {
      if (!opts.onLine) return
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) { opts.onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1) }
    })
    p.stderr.on('data', d => { err = (err + d.toString()).slice(-4000) })
    p.on('error', e => { labProcs.delete(p); reject(e) })
    p.on('close', code => {
      labProcs.delete(p)
      if (labCancelled) return reject(new Error('Cancelled'))
      code === 0 ? resolve() : reject(new Error(`${path.basename(exe)} failed (${code}): ${err.split('\n').filter(Boolean).slice(-3).join(' ')}`))
    })
  })
}
const countFiles = d => { try { return fs.readdirSync(d).length } catch { return 0 } }

ipcMain.handle('as:videolab-preview', async (_e, { name, data, time, model, scale, noise }) => {
  const t = aiTools()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animestudio-pv-'))
  try {
    const input = path.join(dir, String(name || 'media').replace(/[^\w.-]+/g, '_'))
    fs.writeFileSync(input, Buffer.from(data))
    const f = path.join(dir, 'f'), u = path.join(dir, 'u')
    fs.mkdirSync(f); fs.mkdirSync(u)
    labCancelled = false
    await runTool(ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-ss', String(Math.max(0, Number(time) || 0)), '-i', input, '-frames:v', '1', path.join(f, '00000001.png')])
    const cmd = upscaleCmd(t, { model, scale, noise }, f, u)
    try {
      await runTool(cmd.exe, cmd.args, { cwd: path.dirname(cmd.exe) })
    } catch (err) { throw new Error(`${err.message} — ${cmd.label} needs a GPU with Vulkan (update your graphics driver).`) }
    const read = p => { const b = fs.readFileSync(p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }
    return { before: read(path.join(f, '00000001.png')), after: read(path.join(u, '00000001.png')) }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

ipcMain.handle('as:videolab', async (e, { name, data, opts }) => {
  labCancelled = false
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'animestudio-lab-'))
  const safe = String(name || 'media').replace(/[^\w.-]+/g, '_')
  const input = path.join(dir, safe)
  const out = path.join(dir, 'lab-out.mp4')
  fs.writeFileSync(input, Buffer.from(data))
  const send = (progress, speed, fps) => { try { e.sender.send('as:videolab-progress', { progress: Math.max(0, Math.min(1, progress)), speed, fps }) } catch { } }
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d)
  const start = Math.max(0, num(opts.start, 0))
  const dur = Math.max(0.05, num(opts.end, start + 1) - start)
  const srcFps = Math.max(1, num(opts.srcFps, 30))
  const target = opts.targetFps ? Math.min(480, Math.max(1, num(opts.targetFps, srcFps))) : null
  const factor = target ? target / srcFps : 1
  const w = Math.max(16, Math.round(num(opts.width, 1920) / 2) * 2), h = Math.max(16, Math.round(num(opts.height, 1080) / 2) * 2)
  const en = opts.enhance || null
  const slow = !!(opts.slowmo && target)
  const crf = String(Math.min(30, Math.max(10, Math.round(num(opts.crf, 16)))))
  const neuralUp = opts.neuralUpscale || null // { model, scale }
  const useRife = opts.method === 'rife' && !!target
  const pre = [], post = []
  if (en) {
    const d = num(en.denoise, 0), db = num(en.deblock, 0)
    if (d + db > 0.02) pre.push(`hqdn3d=${(1 + 6 * d + 3 * db).toFixed(2)}:${(1 + 4 * d).toFixed(2)}:${(2 + 6 * d).toFixed(2)}:${(2 + 4 * d).toFixed(2)}`)
    const sh = Math.min(2, num(en.sharpen, 0) * 1.4 + num(en.detail, 0) * 0.6)
    if (sh > 0.02) post.push(`unsharp=5:5:${sh.toFixed(2)}:5:5:0`)
  }
  const tag = [en || neuralUp ? `${h}p` : '', target ? (slow ? `${Math.round(factor)}x-slowmo` : `${target}fps`) : '', useRife ? 'RIFE' : '', neuralUp ? String(neuralUp.model || 'ESRGAN').split('-')[0].toUpperCase() : ''].filter(Boolean).join('-') || 'lab'
  const base = safe.replace(/\.[^.]+$/, '')
  const finish = () => { const buf = fs.readFileSync(out); return { name: `${base} [${tag}].mp4`, data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) } }
  const ffProgress = (outDur, from, span, label) => {
    const last = {}
    return line => {
      const [k, v] = line.split('=')
      if (k === 'out_time_us' || k === 'out_time_ms') last.t = Number(v) / 1e6
      else if (k === 'fps') last.fps = Number(v)
      else if (k === 'speed') last.speed = v
      else if (k === 'progress') send(from + span * Math.min(1, (last.t || 0) / outDur), `${label} ${last.speed || ''}`, last.fps)
    }
  }
  try {
    // ---------------- neural path (Real-ESRGAN and/or RIFE on extracted frames) ----------------
    if (neuralUp || useRife) {
      const t = aiTools()
      if (useRife && !t.rife) throw new Error('RIFE is not bundled in this build')
      const fDir = path.join(dir, 'f'), uDir = path.join(dir, 'u'), rDir = path.join(dir, 'r')
      for (const d of [fDir, uDir, rDir]) fs.mkdirSync(d)
      const nEst = Math.max(1, Math.round(dur * srcFps))
      const W = { ex: 0.08, up: neuralUp ? 0.5 : 0, ri: useRife ? 0.3 : 0, enc: 0.12 }
      const tot = W.ex + W.up + W.ri + W.enc
      let at = 0
      // 1) extract source frames (with the pre-clean filters)
      await runTool(ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', input,
        // constant frame rate, aligned to the real timestamps: screen / phone / OBS
        // recordings are often variable-fps, and counting raw frames as if they
        // were srcFps made the interpolated clip shorter (= sped up)
        '-map', '0:v:0', '-vf', [`fps=${srcFps}`, ...pre].join(','), path.join(fDir, '%08d.png')],
        { onLine: ffProgress(dur, 0, W.ex / tot, 'extracting frames') })
      at += W.ex / tot
      const n = countFiles(fDir)
      if (!n) throw new Error('No frames could be extracted from this clip')
      let cur = fDir
      const watch = (d, expect, from, span, label) => setInterval(() => send(from + span * Math.min(1, countFiles(d) / expect), label), 700)
      // 2) Real-ESRGAN upscale
      if (neuralUp) {
        const cmd = upscaleCmd(t, neuralUp, fDir, uDir)
        const iv = watch(uDir, n, at, W.up / tot, cmd.label)
        try {
          await runTool(cmd.exe, cmd.args, { cwd: path.dirname(cmd.exe) })
        } catch (err) { throw new Error(`${err.message} — ${cmd.label} needs a GPU with Vulkan (update your graphics driver), or use the classic GPU enhance.`) }
        finally { clearInterval(iv) }
        at += W.up / tot
        cur = uDir
      }
      // 3) RIFE interpolation to the exact target frame count
      let outFrames = n
      if (useRife) {
        outFrames = Math.max(n, Math.round(n * factor))
        const rifeM = rifeModelPath(t, opts.rifeModel)
        const iv = watch(rDir, outFrames, at, W.ri / tot, `${path.basename(rifeM).replace('rife-', 'RIFE ')} → ${outFrames} frames`)
        try {
          const uhd = Math.max(w, h) > 2600 ? ['-u'] : []
          if (/rife-v4/.test(path.basename(rifeM))) {
            await runTool(t.rife, ['-i', cur, '-o', rDir, '-m', rifeM, '-n', String(outFrames), '-f', '%08d.png', ...uhd], { cwd: path.dirname(t.rife) })
          } else {
            // pre-v4 models only double: chain 2× passes until we reach the target, ffmpeg resamples the rest
            let src = cur, have = n, pass = 0
            while (have < outFrames) {
              const dst = have * 2 >= outFrames ? rDir : rDir + '_p' + (pass++)
              fs.mkdirSync(dst, { recursive: true })
              await runTool(t.rife, ['-i', src, '-o', dst, '-m', rifeM, '-n', String(have * 2), '-f', '%08d.png', ...uhd], { cwd: path.dirname(t.rife) })
              if (src !== cur) fs.rmSync(src, { recursive: true, force: true })
              src = dst; have *= 2
            }
          }
        } catch (err) { throw new Error(`${err.message} — RIFE needs a GPU with Vulkan (update your graphics driver), or use Flow / MCI.`) }
        finally { clearInterval(iv) }
        at += W.ri / tot
        cur = rDir
      }
      // 4) encode (other interpolation methods + final scale/sharpen happen here)
      // normal mode: the output lasts exactly as long as the source span (never faster / slower)
      const outFps = useRife ? (slow ? countFiles(rDir) / (dur * factor) : countFiles(rDir) / dur) : srcFps
      const vf = []
      if (target && !useRife) {
        if (opts.method === 'dup') vf.push(`fps=${target}`)
        else if (opts.method === 'blend') vf.push(`minterpolate=fps=${target}:mi_mode=blend`)
        else vf.push(`minterpolate=fps=${target}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1:${opts.sceneDetect === false ? 'scd=none' : 'scd=fdiff:scd_threshold=10'}`)
        if (slow) vf.push(`setpts=${factor.toFixed(6)}*PTS`)
      }
      vf.push(`scale=${w}:${h}:flags=lanczos`, ...post)
      const outDur = dur * (slow ? factor : 1)
      await runTool(ffmpegPath(), ['-y', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
        '-framerate', outFps.toFixed(6), '-i', path.join(cur, '%08d.png'),
        ...(slow ? [] : ['-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', input]),
        '-map', '0:v:0', ...(slow ? ['-an'] : ['-map', '1:a:0?', '-c:a', 'aac', '-b:a', '192k', '-shortest']),
        '-vf', vf.join(','), ...(slow ? ['-r', String(srcFps)] : target ? ['-r', String(target)] : []),
        '-c:v', 'libx264', '-preset', 'medium', '-crf', crf, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out],
        { onLine: ffProgress(outDur, at, W.enc / tot, 'encoding') })
      send(1, 'done')
      return finish()
    }
    // ---------------- ffmpeg-only path (MCI / blend / dup + classic filters) ----------------
    const vf = [...pre]
    if (target) {
      if (opts.method === 'dup') vf.push(`fps=${target}`)
      else if (opts.method === 'blend') vf.push(`minterpolate=fps=${target}:mi_mode=blend`)
      else vf.push(`minterpolate=fps=${target}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1:${opts.sceneDetect === false ? 'scd=none' : 'scd=fdiff:scd_threshold=10'}`)
    }
    vf.push(`scale=${w}:${h}:flags=lanczos`, ...post)
    if (slow) vf.push(`setpts=${factor.toFixed(6)}*PTS`)
    const outDur = dur * (slow ? factor : 1)
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
      '-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', input,
      '-map', '0:v:0', ...(slow ? ['-an'] : ['-map', '0:a:0?', '-c:a', 'aac', '-b:a', '192k']),
      '-vf', vf.join(','), ...(slow ? ['-r', String(srcFps)] : []),
      '-c:v', 'libx264', '-preset', 'medium', '-crf', crf, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]
    log('videolab', JSON.stringify(args.slice(4)))
    await runTool(ffmpegPath(), args, { onLine: ffProgress(outDur, 0, 1, opts.method === 'mci' ? 'motion-compensated' : 'ffmpeg') })
    return finish()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


// ------------------------------------------------------------------ OpenFX plug-ins (see ofx.cjs)
const { createOfx } = require('./ofx.cjs')
function ofxDir() { return app.isPackaged ? path.join(process.resourcesPath, 'ofx') : path.join(__dirname, 'ofxhost', 'build') }
let ofxMgr = null
function ofx() {
  if (!ofxMgr) ofxMgr = createOfx({
    hostPath: path.join(ofxDir(), process.platform === 'win32' ? 'ofxhost.exe' : 'ofxhost'),
    configPath: path.join(app.getPath('userData'), 'ofx.json'),
    userPluginDir: path.join(app.getPath('userData'), 'OFX', 'Plugins'),
    extraDirs: process.env.AS_OFX_DIR ? [process.env.AS_OFX_DIR] : [],
    log,
  })
  return ofxMgr
}
ipcMain.handle('as:ofx-scan', async (_e, { force } = {}) => ofx().scan(!!force))
ipcMain.handle('as:ofx-add-dir', async () => {
  const r = await dialog.showOpenDialog({ title: 'Choose a folder with OpenFX plug-ins (.ofx.bundle)', properties: ['openDirectory'] })
  if (r.canceled || !r.filePaths[0]) return null
  return ofx().addDir(r.filePaths[0])
})
ipcMain.handle('as:ofx-open-dir', async () => {
  const d = ofx().userPluginDir
  fs.mkdirSync(d, { recursive: true })
  await shell.openPath(d)
  return d
})
ipcMain.handle('as:ofx-render', async (_e, req) => ofx().render(req))
app.on('will-quit', () => { if (ofxMgr) ofxMgr.quit() })

// (The old generic 'as:http' proxy is gone: AI calls go through the server
// gateway now, and a fetch-anything channel was the widest hole in the app.)
// After Effects import: find footage by its saved path, else by file name in the .aep's folder
// tree (max 4 levels, 20k entries). Media files only, max 8 GB — never arbitrary files.
const MEDIA_EXT = /\.(mp4|mov|m4v|mkv|webm|avi|mxf|mts|m2ts|wmv|flv|gif|png|jpe?g|webp|bmp|tiff?|psd|exr|wav|mp3|aac|m4a|flac|ogg|aif|aiff)$/i
ipcMain.handle('as:find-media', async (_e, { path: wanted, projectFile }) => {
  const name = path.basename(String(wanted || '').replace(/\\/g, '/'))
  if (!name || !MEDIA_EXT.test(name)) return null
  const ok = p => { try { const st = fs.statSync(p); return st.isFile() && st.size < 8e9 } catch { return false } }
  let hit = ok(String(wanted)) && MEDIA_EXT.test(String(wanted)) ? String(wanted) : null
  if (!hit && projectFile && ok(projectFile)) {
    const root = path.dirname(String(projectFile))
    let seen = 0
    const walk = (dir, depth) => {
      if (hit || depth > 4 || seen > 20000) return
      let ents = []
      try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const d of ents) {
        if (hit) return
        seen++
        const p = path.join(dir, d.name)
        if (d.isFile() && d.name.toLowerCase() === name.toLowerCase()) hit = p
        else if (d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules') walk(p, depth + 1)
      }
    }
    walk(root, 0)
  }
  if (!hit) return null
  const buf = fs.readFileSync(hit)
  log('aep relink', name, '←', hit)
  return { name: path.basename(hit), data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }
})
ipcMain.handle('as:gpu', async () => JSON.stringify(await app.getGPUInfo('basic')))

function createWindow() {
  log('start', app.getVersion(), process.execPath, 'appDir=' + APP_DIR, 'exists=' + fs.existsSync(path.join(APP_DIR, 'index.html')), safeGpu ? 'safe-gpu' : 'gpu')
  const win = new BrowserWindow({
    show: false,
    width: 1600, height: 960, minWidth: 1100, minHeight: 700,
    backgroundColor: '#1b1b1b',
    title: 'AnimeStudio',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true, // preload only uses contextBridge + ipcRenderer
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  })
  win.removeMenu() // free Ctrl+N / Ctrl+T / Ctrl+R… for the After Effects keymap
  // links open in the user's browser — https only, never file:/javascript:/custom schemes
  win.webContents.setWindowOpenHandler(({ url }) => { if (isSafeExternal(url)) void shell.openExternal(url); return { action: 'deny' } })
  // the window never navigates away from the app (a hijacked page can't replace it)
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://animestudio/')) { e.preventDefault(); if (isSafeExternal(url)) void shell.openExternal(url) } })
  win.webContents.on('will-attach-webview', e => e.preventDefault())
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools()
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen())
  })
  let shown = false
  const reveal = () => { if (shown || win.isDestroyed()) return; shown = true; win.maximize(); win.show() }
  win.once('ready-to-show', reveal)
  setTimeout(reveal, 6000) // never leave an invisible window behind
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    log('did-fail-load', code, desc, url)
    if (code === -3) return // aborted (navigation replaced) — harmless
    reveal()
    dialog.showErrorBox('AnimeStudio', `No se pudo cargar el editor (${code} ${desc}).\n${url}\n\nLog: ${logFile || ''}`)
  })
  let renderCrashes = 0
  win.webContents.on('render-process-gone', (_e, d) => {
    log('render-process-gone', JSON.stringify(d))
    if (d.reason === 'clean-exit') return
    if (++renderCrashes <= 2) win.webContents.reload()
    else dialog.showErrorBox('AnimeStudio', `El editor se cerró (${d.reason}). Log: ${logFile || ''}`)
  })
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 3) log('renderer', message) })
  win.loadURL('app://animestudio/index.html').catch(e => log('loadURL', e))
  // CI / support smoke test: AS_SMOKE=<png path> loads the app, checks the desktop bridge, saves a screenshot, quits
  if (process.env.AS_SMOKE) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      const info = await win.webContents.executeJavaScript(`(async () => {
        const has = !!window.animeStudioDesktop
        let conv = 'skipped'
        if (has && ${JSON.stringify(process.env.AS_SMOKE_MEDIA || '')}) {
          const r = await fetch(${JSON.stringify(process.env.AS_SMOKE_MEDIA ? 'app://animestudio/__smoke_media' : '')})
          const buf = await r.arrayBuffer()
          const out = await window.animeStudioDesktop.transcode('smoke.mkv', buf, 'proxy')
          conv = out.name + ' ' + out.data.byteLength
          const inf = await window.animeStudioDesktop.transcode('smoke.mkv', buf, 'influx')
          conv += ' | influx ' + inf.name + ' ' + inf.data.byteLength
          const lab = await window.animeStudioDesktop.videolab('smoke.mkv', buf, { start: 0, end: 0.5, srcFps: 30, targetFps: 60, method: 'mci', sceneDetect: true, width: 640, height: 360, enhance: { denoise: 0.3, deblock: 0.2, sharpen: 0.4, detail: 0.2 }, crf: 22 })
          conv += ' | videolab ' + lab.name + ' ' + lab.data.byteLength
        }
        const ai = has && window.animeStudioDesktop.aiTools ? await window.animeStudioDesktop.aiTools() : null
        let ofx = null
        if (has && window.animeStudioDesktop.ofxScan) {
          const sc = await window.animeStudioDesktop.ofxScan(true)
          const pl = sc.results.flatMap(r => r.plugins)
          ofx = { hostOk: sc.hostOk, plugins: pl.map(p => p.label), errors: sc.results.filter(r => r.err).map(r => r.err) }
          if (pl[0]) {
            const w = 32, hh = 16, px = new Uint8Array(w * hh * 4)
            for (let i = 0; i < px.length; i += 4) { px[i] = 200; px[i + 1] = 100; px[i + 2] = 50; px[i + 3] = 255 }
            try {
              const r = await window.animeStudioDesktop.ofxRender({ bundle: pl[0].bundle, index: pl[0].index, w, h: hh, time: 0, params: { invert: 1 }, data: px.buffer })
              const o = new Uint8Array(r.data)
              ofx.render = [o[0], o[1], o[2], o[3]].join(',')
            } catch (e) { ofx.render = 'ERR ' + e.message }
          }
        }
        return JSON.stringify({ has, conv, ai, ofx, title: document.title, gl: !!document.createElement('canvas').getContext('webgl2') })
      })()`)
      console.log('[smoke]', info)
      try { fs.writeFileSync(process.env.AS_SMOKE + '.json', info) } catch { }
      const img = await win.webContents.capturePage()
      fs.writeFileSync(process.env.AS_SMOKE, img.toPNG())
      app.quit()
    }, 6000))
  }
}

app.whenReady().then(async () => {
  setupAutoUpdate()
  protocol.handle('app', req => {
    try { return serveApp(req) } catch (e) { log('protocol', req.url, e); return new Response(String(e), { status: 500 }) }
  })
  // allow microphone/camera prompts used by some panels
  // only what the editor uses: mic/camera (record panels), clipboard, fullscreen
  const ALLOWED_PERMS = new Set(['media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'window-management'])
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(ALLOWED_PERMS.has(perm) && wc.getURL().startsWith('app://animestudio/')))
  session.defaultSession.setPermissionCheckHandler((wc, perm) => ALLOWED_PERMS.has(perm) && !!wc && wc.getURL().startsWith('app://animestudio/'))
  // the web build's offline service worker must never run in the desktop app:
  // after an update it served the OLD cached index/chunks → blank window.
  try { await session.defaultSession.clearStorageData({ storages: ['serviceworkers'] }) } catch (e) { log('clearStorage', e) }
  createWindow()
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow() })
}).catch(e => { log('whenReady', e); dialog.showErrorBox('AnimeStudio', String(e && e.stack || e)) })

// eval stays allowed: expressions and .jsx scripts are evaluated in the page
const CSP = [
  "default-src 'self' app:",
  "script-src 'self' app: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "worker-src 'self' app: blob:",
  "style-src 'self' app: 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' app: data: blob: https://fonts.gstatic.com",
  "img-src 'self' app: data: blob: https:",
  "media-src 'self' app: data: blob: https:",
  "connect-src 'self' app: data: blob: https: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ')

// ---------- auto-update (installed version only; the portable .exe is updated by hand) ----------
// Reads latest.yml from the newest GitHub Release; downloads in the background and asks to restart.
function setupAutoUpdate() {
  if (!app.isPackaged || process.env.AS_SMOKE || process.env.PORTABLE_EXECUTABLE_DIR) return
  let autoUpdater
  try { ({ autoUpdater } = require('electron-updater')) } catch (e) { log('updater missing', e); return }
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  let upWin = null, mode = 'idle'
  const UPDATE_HTML = (ver) => `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0}body{font-family:Segoe UI,system-ui,sans-serif;color:#fff;height:100vh;overflow:hidden;user-select:none;-webkit-app-region:drag;
  background:radial-gradient(120% 90% at 80% 10%,#ff7eb3 0%,#7a3cff 45%,#14102a 100%)}
  .moon{position:absolute;right:-60px;top:-60px;width:260px;height:260px;border-radius:50%;background:radial-gradient(circle,#fff6 0,#fff0 70%)}
  .city{position:absolute;bottom:0;left:0;right:0;height:120px;background:linear-gradient(#0000,#0b0820);clip-path:polygon(0 70%,6% 70%,6% 40%,12% 40%,12% 60%,20% 60%,20% 25%,27% 25%,27% 55%,35% 55%,35% 35%,42% 35%,42% 65%,50% 65%,50% 20%,56% 20%,56% 50%,64% 50%,64% 38%,72% 38%,72% 62%,80% 62%,80% 30%,87% 30%,87% 58%,94% 58%,94% 45%,100% 45%,100% 100%,0 100%)}
  .p{position:absolute;top:-20px;width:12px;height:9px;background:#ffc0dc;border-radius:12px 0;opacity:.85;animation:f linear infinite}
  @keyframes f{to{transform:translate(-120px,560px) rotate(540deg)}}
  .box{position:absolute;left:36px;right:36px;top:70px}
  h1{font-size:30px;font-weight:800;letter-spacing:.5px;text-shadow:0 0 18px #ff7eb3}h1 span{color:#ffd1e8}
  p{opacity:.85;margin-top:8px;font-size:14px}
  .bar{margin-top:26px;height:12px;border-radius:8px;background:#ffffff22;overflow:hidden;box-shadow:0 0 0 1px #fff3 inset}
  .fill{height:100%;width:0;background:linear-gradient(90deg,#ffd1e8,#ff7eb3,#a98bff);box-shadow:0 0 16px #ff7eb3;transition:width .3s}
  #st{margin-top:10px;font-size:13px;opacity:.9}
  .btns{margin-top:22px;display:flex;gap:10px;-webkit-app-region:no-drag}
  button{border:0;border-radius:10px;padding:10px 18px;font-weight:700;font-size:14px;cursor:pointer}
  .go{background:linear-gradient(90deg,#ff7eb3,#a98bff);color:#fff;box-shadow:0 4px 18px #ff7eb366}.later{background:#ffffff22;color:#fff}
  .hide{display:none}</style></head><body><div class="moon"></div><div class="city"></div><div id="pt"></div>
  <div class="box"><h1>¡Nueva versión <span>${ver}</span>!</h1><p id="msg">AnimeStudio tiene una actualización lista para descargar.</p>
  <div id="prog" class="hide"><div class="bar"><div class="fill" id="fill"></div></div><div id="st">Preparando…</div></div>
  <div class="btns" id="btns"><button class="go" onclick="document.title='now'">Actualizar ahora</button><button class="later" onclick="document.title='later'">Más tarde</button></div></div>
  <script>for(let i=0;i<26;i++){const d=document.createElement('div');d.className='p';d.style.left=(Math.random()*120)+'%';d.style.animationDuration=(5+Math.random()*7)+'s';d.style.animationDelay=(-Math.random()*10)+'s';document.getElementById('pt').appendChild(d)}
  window.setProg=(pct,txt)=>{document.getElementById('btns').classList.add('hide');document.getElementById('prog').classList.remove('hide');document.getElementById('fill').style.width=pct+'%';document.getElementById('st').textContent=txt}
  window.setMsg=(t)=>{document.getElementById('msg').textContent=t}</script></body></html>`
  const js = (code) => { if (upWin && !upWin.isDestroyed()) upWin.webContents.executeJavaScript(code).catch(() => {}) }
  autoUpdater.on('error', e => { log('update error', e && e.message); if (mode === 'downloading') { js(`setMsg('No se pudo descargar. Se reintentará más tarde.')`); setTimeout(() => upWin && upWin.close(), 4000); mode = 'idle' } })
  autoUpdater.on('update-available', info => {
    log('update available', info && info.version)
    if (upWin || mode !== 'idle') return
    const parent = BrowserWindow.getAllWindows()[0]
    upWin = new BrowserWindow({ width: 560, height: 360, frame: false, resizable: false, parent, modal: false, show: false, backgroundColor: '#14102a',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
    upWin.on('closed', () => { upWin = null })
    upWin.once('ready-to-show', () => upWin && upWin.show())
    upWin.webContents.on('page-title-updated', (_e, t) => {
      if (t === 'now') {
        mode = 'downloading'; js(`setProg(0,'Descargando…')`); upWin.setClosable(false)
        autoUpdater.downloadUpdate().catch(e => log('download failed', e && e.message))
      } else if (t === 'later') {
        mode = 'background'; upWin.close()
        autoUpdater.downloadUpdate().catch(e => log('download failed', e && e.message)) // installs silently on quit
      }
    })
    upWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(UPDATE_HTML(info.version)))
  })
  autoUpdater.on('download-progress', p => {
    if (mode !== 'downloading') return
    const mb = (n) => (n / 1048576).toFixed(1)
    js(`setProg(${Math.round(p.percent || 0)},'Descargando… ${mb(p.transferred)} / ${mb(p.total)} MB · ${mb(p.bytesPerSecond)} MB/s')`)
  })
  autoUpdater.on('update-downloaded', () => {
    if (mode !== 'downloading') return // "Más tarde": installs silently when the app closes
    js(`setProg(100,'¡Listo! Instalando y reiniciando…')`)
    setTimeout(() => { app.isQuitting = true; autoUpdater.quitAndInstall(true, true) }, 1500) // silent: no Windows installer screen
  })
  const check = () => autoUpdater.checkForUpdates().catch(e => log('update check failed', e && e.message))
  setTimeout(check, 8000)
  setInterval(check, 4 * 60 * 60 * 1000) // every 4 h while open
}

function isSafeExternal(url) {
  try { const u = new URL(url); return u.protocol === 'https:' || u.protocol === 'mailto:' } catch { return false }
}

function serveApp(req) {
  {
    const { pathname } = new URL(req.url)
    let rel = decodeURIComponent(pathname)
    if (rel === '/__smoke_media' && process.env.AS_SMOKE_MEDIA) return net.fetch(pathToFileURL(process.env.AS_SMOKE_MEDIA).toString())
    if (rel.endsWith('/')) rel += 'index.html'
    let file = path.normalize(path.join(APP_DIR, rel))
    const rootN = path.resolve(APP_DIR), fileN = path.resolve(file)
    const root = rootN.endsWith(path.sep) ? rootN : rootN + path.sep // "app" must not match "app-evil"
    const inside = process.platform === 'win32' ? (fileN + path.sep).toLowerCase().startsWith(root.toLowerCase()) : (fileN + path.sep).startsWith(root)
    if (!inside) return new Response('forbidden', { status: 403 })
    if (!fs.existsSync(file) && fs.existsSync(file + '.html')) file += '.html'
    if (!fs.existsSync(file)) file = path.join(APP_DIR, 'index.html')
    if (!/\.html?$/i.test(file)) return net.fetch(pathToFileURL(file).toString())
    // HTML gets a Content-Security-Policy: no remote scripts, no plugins, no framing
    return net.fetch(pathToFileURL(file).toString()).then(async r => new Response(await r.arrayBuffer(), {
      status: r.status,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP },
    }))
  }
}

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
// TWIXTOR PRO: canal RIFE neuronal para el efecto Twixtor (aditivo)
require('./twixtor-rife-main.cjs').register({ aiTools, runTool })
