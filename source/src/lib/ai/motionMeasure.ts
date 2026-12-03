/**
 * ANIME STUDIO — measured camera motion of a reference edit.
 *
 * Global motion between consecutive low-res luma frames (block matching with a
 * sub-pixel parabola fit, plus a zoom search): how far the picture moved and
 * scaled. Integrated per shot it gives the exact pan / zoom / shake curves of
 * the edit, which the template turns into real keyframes — the model never
 * guesses timings or amounts.
 */

export interface MotionSample { dx: number; dy: number; ds: number }

/** Per-shot measured motion, times relative to the shot start, offsets in comp px (y-up). */
export interface ShotMotion {
  t: number[]
  x: number[]
  y: number[]
  scale: number[]
  /** RMS of the high-frequency part (px) — how violent the shake is. */
  shake: number
  /** Total smooth travel (px) and zoom change — how much "camera move" there is. */
  travel: number
  zoom: number
  /** Frame-exact analysis only: rotation (deg, clockwise +), peak speed (comp px/frame), real shake. */
  rot?: number[]
  peakSpeed?: number
  shakeOn?: boolean
}

/** Mean absolute difference of cur vs prev warped by (sx, sy, s) around the center; cropped border. */
function cost(prev: Float32Array, cur: Float32Array, W: number, H: number, sx: number, sy: number, s: number, step = 1): number {
  const cx = W / 2, cy = H / 2
  const m = 4
  let acc = 0, n = 0
  for (let y = m; y < H - m; y += step) {
    const py = cy + (y - cy) / s - sy
    const y0 = Math.floor(py), fy = py - y0
    if (y0 < 0 || y0 >= H - 1) continue
    for (let x = m; x < W - m; x += step) {
      const px = cx + (x - cx) / s - sx
      const x0 = Math.floor(px), fx = px - x0
      if (x0 < 0 || x0 >= W - 1) continue
      const i = y0 * W + x0
      const v = (prev[i] * (1 - fx) + prev[i + 1] * fx) * (1 - fy) + (prev[i + W] * (1 - fx) + prev[i + W + 1] * fx) * fy
      acc += Math.abs(cur[y * W + x] - v); n++
    }
  }
  return n ? acc / n : 1e9
}

/** Sub-pixel minimum of three samples at -1, 0, +1. */
function parabola(a: number, b: number, c: number): number {
  const d = a - 2 * b + c
  return d > 1e-9 ? Math.max(-0.5, Math.min(0.5, (a - c) / (2 * d))) : 0
}

/** Motion of `cur` relative to `prev` (content displacement, image px, y-down; ds = scale ratio). */
export function estimateMotion(prev: Float32Array, cur: Float32Array, W: number, H: number, R = 3): MotionSample {
  let best = Infinity, bx = 0, by = 0
  for (let sy = -R; sy <= R; sy++) for (let sx = -R; sx <= R; sx++) {
    const c = cost(prev, cur, W, H, sx, sy, 1, 2) // coarse: every other pixel
    if (c < best) { best = c; bx = sx; by = sy }
  }
  best = cost(prev, cur, W, H, bx, by, 1)
  // zoom search at the integer translation
  const scales = [0.94, 0.97, 1, 1.03, 1.06]
  const cs = scales.map(s => cost(prev, cur, W, H, bx, by, s))
  let si = 2; for (let i = 0; i < cs.length; i++) if (cs[i] < cs[si]) si = i
  let ds = scales[si]
  if (si > 0 && si < scales.length - 1) ds += parabola(cs[si - 1], cs[si], cs[si + 1]) * 0.03
  // sub-pixel translation at that zoom
  best = cost(prev, cur, W, H, bx, by, ds)
  const xl = cost(prev, cur, W, H, bx - 1, by, ds), xr = cost(prev, cur, W, H, bx + 1, by, ds)
  const yu = cost(prev, cur, W, H, bx, by - 1, ds), yd = cost(prev, cur, W, H, bx, by + 1, ds)
  const fx = parabola(xl, best, xr), fy = parabola(yu, best, yd)
  // aperture problem: an axis with no texture (vertical stripes → no vertical
  // information) has a flat cost curve — trust it as "no motion" on that axis
  const flat = (a: number, c: number) => (Math.min(a, c) - best) < Math.max(0.0015, best * 0.04)
  const dx = flat(xl, xr) ? 0 : bx + fx
  const dy = flat(yu, yd) ? 0 : by + fy
  return refineLK(prev, cur, W, H, dx, dy, ds)
}

/**
 * Gauss-Newton (Lucas–Kanade) refinement of translation + zoom on the full
 * frame. Tikhonov damping keeps untextured axes (aperture problem) near the
 * block-matching estimate instead of drifting.
 */
function refineLK(prev: Float32Array, cur: Float32Array, W: number, H: number, dx: number, dy: number, ds: number): MotionSample {
  const cx = W / 2, cy = H / 2, m = 3
  let tx = dx, ty = dy, a = 1 / ds
  for (let it = 0; it < 4; it++) {
    // normal equations for p = (tx, ty, a); warp X = c + a(x - c) - t
    const Hm = [0, 0, 0, 0, 0, 0, 0, 0, 0], g = [0, 0, 0]
    let n = 0
    for (let y = m; y < H - m; y++) {
      const py = cy + a * (y - cy) - ty
      const y0 = Math.floor(py), fy = py - y0
      if (y0 < 1 || y0 >= H - 2) continue
      for (let x = m; x < W - m; x++) {
        const px = cx + a * (x - cx) - tx
        const x0 = Math.floor(px), fx = px - x0
        if (x0 < 1 || x0 >= W - 2) continue
        const i = y0 * W + x0
        const v = (prev[i] * (1 - fx) + prev[i + 1] * fx) * (1 - fy) + (prev[i + W] * (1 - fx) + prev[i + W + 1] * fx) * fy
        const Ix = (prev[i + 1] - prev[i - 1] + prev[i + W + 1] - prev[i + W - 1]) * 0.25
        const Iy = (prev[i + W] - prev[i - W] + prev[i + W + 1] - prev[i - W + 1]) * 0.25
        const e = v - cur[y * W + x]
        const J0 = -Ix, J1 = -Iy, J2 = Ix * (x - cx) + Iy * (y - cy)
        Hm[0] += J0 * J0; Hm[1] += J0 * J1; Hm[2] += J0 * J2
        Hm[4] += J1 * J1; Hm[5] += J1 * J2; Hm[8] += J2 * J2
        g[0] += J0 * e; g[1] += J1 * e; g[2] += J2 * e
        n++
      }
    }
    if (n < 50) break
    Hm[3] = Hm[1]; Hm[6] = Hm[2]; Hm[7] = Hm[5]
    // damping relative to the strongest axis (aperture guard)
    const lam = 1e-3 * Math.max(Hm[0], Hm[4], 1e-9)
    Hm[0] += lam; Hm[4] += lam; Hm[8] += lam * 400
    const d = solve3(Hm, g.map(v => -v))
    if (!d) break
    tx += d[0]; ty += d[1]; a += d[2]
    if (Math.abs(d[0]) + Math.abs(d[1]) < 0.01 && Math.abs(d[2]) < 1e-4) break
  }
  if (!Number.isFinite(tx + ty + a) || a < 0.8 || a > 1.25 || Math.abs(tx) > 8 || Math.abs(ty) > 8) return { dx, dy, ds }
  return { dx: tx, dy: ty, ds: 1 / a }
}

function solve3(A: number[], b: number[]): number[] | null {
  const det = A[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * A[7] - A[4] * A[6])
  if (Math.abs(det) < 1e-18) return null
  const inv = [
    A[4] * A[8] - A[5] * A[7], A[2] * A[7] - A[1] * A[8], A[1] * A[5] - A[2] * A[4],
    A[5] * A[6] - A[3] * A[8], A[0] * A[8] - A[2] * A[6], A[2] * A[3] - A[0] * A[5],
    A[3] * A[7] - A[4] * A[6], A[1] * A[6] - A[0] * A[7], A[0] * A[4] - A[1] * A[3],
  ]
  return [0, 1, 2].map(r => (inv[r * 3] * b[0] + inv[r * 3 + 1] * b[1] + inv[r * 3 + 2] * b[2]) / det)
}

/** Moving average (centered, window in samples). */
function smooth(a: number[], win: number): number[] {
  const h = Math.max(1, Math.floor(win / 2))
  return a.map((_, i) => {
    let s = 0, n = 0
    for (let j = Math.max(0, i - h); j <= Math.min(a.length - 1, i + h); j++) { s += a[j]; n++ }
    return s / n
  })
}

/**
 * Integrate per-sample motion over one shot. `samples[k]` is the motion that
 * arrived at sample k; `rate` samples/s; `pxScale` converts analysis px → comp px.
 */
export function shotMotion(samples: MotionSample[], k0: number, k1: number, rate: number, pxScale: number): ShotMotion {
  const t: number[] = [0], x: number[] = [0], y: number[] = [0], scale: number[] = [1]
  let cx = 0, cy = 0, cs = 1
  for (let k = k0 + 1; k <= k1; k++) {
    const m = samples[k]
    if (!m) continue
    cx += m.dx * pxScale
    cy -= m.dy * pxScale // image y-down → comp y-up
    cs *= m.ds
    t.push(+((k - k0) / rate).toFixed(4)); x.push(cx); y.push(cy); scale.push(cs)
  }
  const win = Math.max(3, Math.round(rate * 0.3))
  const sx = smooth(x, win), sy = smooth(y, win)
  let hf = 0
  for (let i = 0; i < x.length; i++) hf += (x[i] - sx[i]) ** 2 + (y[i] - sy[i]) ** 2
  const shake = Math.sqrt(hf / Math.max(1, x.length))
  const travel = Math.hypot(sx[sx.length - 1] - sx[0], sy[sy.length - 1] - sy[0])
  const zoom = scale[scale.length - 1] - 1
  return { t, x, y, scale, shake: +shake.toFixed(2), travel: +travel.toFixed(1), zoom: +zoom.toFixed(3) }
}

/** Keep at most `max` keyframes (evenly decimated, always first and last). */
export function decimate<T>(arr: T[], max: number): number[] {
  if (arr.length <= max) return arr.map((_, i) => i)
  const out: number[] = []
  const step = (arr.length - 1) / (max - 1)
  for (let i = 0; i < max; i++) out.push(Math.round(i * step))
  return [...new Set(out)]
}
