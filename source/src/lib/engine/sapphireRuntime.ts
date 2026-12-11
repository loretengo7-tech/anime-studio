/**
 * ANIME STUDIO — runtime registration for the "Sapphire & BCC FX" pack.
 *
 *  1. Registry: pushes the pack's EffectDefs into FX_PACK_DEFS, so effects.ts
 *     (which spreads FX_PACK_DEFS into EFFECT_DEFS / EFFECT_MAP right after its
 *     imports) picks them up with zero changes to that file.
 *  2. Renderer: teaches the existing FxChain (fxpack.ts) to run the pack's
 *     multi-pass chains. fxpack keeps its own private pass map, so instead of
 *     touching that file we extend the class here: `FxChain.wants` now also
 *     reports pack effects, and `apply` runs them first through a small runner
 *     with the same pass semantics (pooled FBOs, u_tex/u_orig/u_aux/u_dir/
 *     u_radius uniforms, per-pass scale, frame history) before handing the
 *     result to the original chain. Import order guarantees this runs after
 *     fxpack is fully initialized (effects.ts imports fxpack first).
 *
 *  Cleaner alternative if a reviewer prefers it: move PREMIUM_FX into fxpack's
 *  EFFECTS array (2 lines there) and delete the patch below — both paths use
 *  the same pass objects.
 */
import { effectOpacity, OPACITY_FS } from './effectOpacity'
import type { EffectInstance } from './types'
import { FX_PACK_DEFS, FxChain, isPackEffect } from './fxpack'
import { evalEffectParam } from './keyframes'
import { PREMIUM_FX } from './sapphirePack'
import type { SxEffect, SxPass, SxSrc } from './sfxShared'
import { COLORASX_FX } from './colorasx'

const PREMIUM_MAP = new Map<string, SxEffect>([...PREMIUM_FX, ...COLORASX_FX].map(e => [e.def.type, e]))

// ---------------------------------------------------------------- 1. registry
if (!FX_PACK_DEFS.some(d => d.type === 'sx_glow_beautiful')) {
  FX_PACK_DEFS.push(...PREMIUM_FX.map(e => ({ ...e.def, pack: 'Sapphire & BCC' })))
}
if (!FX_PACK_DEFS.some(d => d.type === 'casx_primaries')) FX_PACK_DEFS.push(...COLORASX_FX.map(e => e.def))

// ---------------------------------------------------------------- 2. runner
interface Target { fbo: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number }
const VS = `attribute vec2 a_pos; varying vec2 v_uv; void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`
const COPY_FS = `precision highp float; varying vec2 v_uv; uniform sampler2D u_tex; void main(){ gl_FragColor = texture2D(u_tex, v_uv); }`

/** Same pass-runner semantics as FxChain.apply, restricted to premium effects. */
class SxRunner {
  private progs = new Map<string, { p: WebGLProgram; loc: Map<string, WebGLUniformLocation | null> } | null>()
  private pool: Target[] = []
  private inUse = new Set<Target>()
  private hist = new Map<string, { cur: Target; prev: Target; tc: number; tp: number }>()
  private vbo: WebGLBuffer
  constructor(private gl: WebGLRenderingContext) {
    this.vbo = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  }

  private prog(fs: string) {
    if (this.progs.has(fs)) return this.progs.get(fs)!
    const gl = this.gl
    const mk = (t: number, s: string) => { const sh = gl.createShader(t)!; gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { console.warn('[sapphire]', gl.getShaderInfoLog(sh)); return null } return sh }
    const v = mk(gl.VERTEX_SHADER, VS), f = mk(gl.FRAGMENT_SHADER, fs)
    if (!v || !f) { this.progs.set(fs, null); return null }
    const p = gl.createProgram()!
    gl.attachShader(p, v); gl.attachShader(p, f)
    gl.bindAttribLocation(p, 0, 'a_pos')
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { this.progs.set(fs, null); return null }
    const e = { p, loc: new Map<string, WebGLUniformLocation | null>() }
    this.progs.set(fs, e)
    return e
  }

  private target(w: number, h: number): Target {
    let t = this.pool.find(x => !this.inUse.has(x) && x.w === w && x.h === h)
    if (!t) {
      const gl = this.gl
      const tex = gl.createTexture()!
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      const fbo = gl.createFramebuffer()!
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      t = { fbo, tex, w, h }
      this.pool.push(t)
      if (this.pool.length > 32) { const old = this.pool.shift()!; gl.deleteTexture(old.tex); gl.deleteFramebuffer(old.fbo) }
    }
    this.inUse.add(t)
    return t
  }

  private mkTarget(w: number, h: number): Target {
    const gl = this.gl
    const tex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const fbo = gl.createFramebuffer()!
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    return { fbo, tex, w, h }
  }
  private freeTarget(t: Target) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fbo) }

  /** Previous frame of this input (same policy as fxpack: none on seek/scrub/first frame). */
  private history(key: string, input: WebGLTexture, w: number, h: number, t: number): WebGLTexture | null {
    const gl = this.gl
    let e = this.hist.get(key)
    if (e && (e.cur.w !== w || e.cur.h !== h)) { this.freeTarget(e.cur); this.freeTarget(e.prev); this.hist.delete(key); e = undefined }
    if (!e) {
      e = { cur: this.mkTarget(w, h), prev: this.mkTarget(w, h), tc: NaN, tp: NaN }
      this.hist.set(key, e)
      if (this.hist.size > 12) { const [k0, old] = this.hist.entries().next().value!; this.freeTarget(old.cur); this.freeTarget(old.prev); this.hist.delete(k0) }
    }
    if (!(Math.abs(t - e.tc) < 1e-4)) {
      const x = e.prev; e.prev = e.cur; e.cur = x; e.tp = e.tc; e.tc = t
      const pr = this.prog(COPY_FS)
      if (pr) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, e.cur.fbo)
        gl.viewport(0, 0, w, h)
        gl.useProgram(pr.p)
        if (!pr.loc.has('u_tex')) pr.loc.set('u_tex', gl.getUniformLocation(pr.p, 'u_tex'))
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, input); gl.uniform1i(pr.loc.get('u_tex')!, 0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }
    }
    const dt = e.tc - e.tp
    return dt > 1e-4 && dt <= 0.1 ? e.prev.tex : null
  }

  apply(src: WebGLTexture, srcW: number, srcH: number, maxW: number, effects: EffectInstance[], localTime: number, compTime: number, extra: { matte?: WebGLTexture | null; key?: string } = {}): WebGLTexture {
    const gl = this.gl
    this.inUse.clear()
    const k = Math.min(1, maxW / Math.max(1, srcW))
    const W = Math.max(2, Math.round(srcW * k)), H = Math.max(2, Math.round(srcH * k))
    let cur = src
    gl.disable(gl.BLEND)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    for (const inst of effects) {
      if (!inst.enabled) continue
      const fx = PREMIUM_MAP.get(inst.type)
      if (!fx) continue
      const params: Record<string, number> = {}
      for (const pd of fx.def.params) params[pd.key] = evalEffectParam(inst, pd.key, localTime) ?? pd.default
      const orig = cur
      const histTex = fx.history ? (this.history(`${extra.key ?? ''}:${inst.id}`, orig, W, H, compTime) ?? orig) : orig
      const outs: WebGLTexture[] = []
      let prev = cur
      fx.passes.forEach((pass: SxPass) => {
        const pr = this.prog(pass.fs)
        if (!pr) return
        const s = pass.scale ?? 1
        const t = this.target(Math.max(2, Math.round(W * s)), Math.max(2, Math.round(H * s)))
        const pick = (x: SxSrc | undefined): WebGLTexture => x === undefined || x === 'prev' ? prev : x === 'orig' ? orig : x === 'matte' ? (extra.matte ?? orig) : x === 'hist' ? histTex : outs[x] ?? prev
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo)
        gl.viewport(0, 0, t.w, t.h)
        gl.useProgram(pr.p)
        const L = (n: string) => { if (!pr.loc.has(n)) pr.loc.set(n, gl.getUniformLocation(pr.p, n)); return pr.loc.get(n)! }
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, pick(pass.input)); gl.uniform1i(L('u_tex'), 0)
        gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, orig); gl.uniform1i(L('u_orig'), 6)
        gl.activeTexture(gl.TEXTURE7); gl.bindTexture(gl.TEXTURE_2D, pass.aux !== undefined ? pick(pass.aux) : orig); gl.uniform1i(L('u_aux'), 7)
        gl.uniform2f(L('u_res'), t.w, t.h)
        gl.uniform1f(L('u_time'), compTime)
        gl.uniform2f(L('u_dir'), pass.dir?.[0] ?? 0, pass.dir?.[1] ?? 0)
        gl.uniform1f(L('u_radius'), (pass.radius?.(params) ?? 0) * s * k)
        for (const [key, v] of Object.entries(params)) gl.uniform1f(L(`u_p_${key}`), v)
        fx.bind?.(gl, L, params)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        outs.push(t.tex)
        prev = t.tex
      })
      cur = prev
      // AE Effect Opacity: blend this effect's result with its input
      const fxOp = effectOpacity(inst, localTime)
      if (fxOp < 0.999) {
        const pr = this.prog(OPACITY_FS)
        if (pr) {
          const t = this.target(W, H)
          gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo)
          gl.viewport(0, 0, t.w, t.h)
          gl.useProgram(pr.p)
          const L = (n: string) => { if (!pr.loc.has(n)) pr.loc.set(n, gl.getUniformLocation(pr.p, n)); return pr.loc.get(n)! }
          gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, cur); gl.uniform1i(L('u_tex'), 0)
          gl.activeTexture(gl.TEXTURE6); gl.bindTexture(gl.TEXTURE_2D, orig); gl.uniform1i(L('u_orig'), 6)
          gl.uniform1f(L('u_op'), fxOp)
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
          cur = t.tex
        }
      }
    }
    gl.activeTexture(gl.TEXTURE0)
    return cur
  }
}

const runners = new Map<WebGLRenderingContext, SxRunner>()
const runnerFor = (gl: WebGLRenderingContext): SxRunner => {
  let r = runners.get(gl)
  if (!r) { r = new SxRunner(gl); runners.set(gl, r) }
  return r
}

// ---------------------------------------------------------------- 3. patch FxChain
type FxApply = FxChain['apply']
const fxAny = FxChain as unknown as { __sxPatched?: boolean }
if (!fxAny.__sxPatched) {
  fxAny.__sxPatched = true
  const origWants = FxChain.wants
  FxChain.wants = (effects: EffectInstance[]) => origWants(effects) || effects.some(e => e.enabled && PREMIUM_MAP.has(e.type))
  const origApply: FxApply = FxChain.prototype.apply
  FxChain.prototype.apply = function (this: FxChain, src: WebGLTexture, srcW: number, srcH: number, maxW: number, effects: EffectInstance[], localTime: number, compTime: number, extra: { matte?: WebGLTexture | null; key?: string } = {}) {
    const mine = effects.filter(e => e.enabled && PREMIUM_MAP.has(e.type))
    if (!mine.length) return origApply.call(this, src, srcW, srcH, maxW, effects, localTime, compTime, extra)
    const gl = (this as unknown as { gl: WebGLRenderingContext }).gl
    const out = runnerFor(gl).apply(src, srcW, srcH, maxW, mine, localTime, compTime, extra)
    const rest = effects.filter(e => !mine.includes(e))
    if (!rest.some(e => e.enabled && isPackEffect(e.type))) return out
    return origApply.call(this, out, srcW, srcH, maxW, rest, localTime, compTime, extra)
  }
}
