/**
 * ANIME STUDIO — decode EVERY frame of an MP4 / MOV with WebCodecs (no seeks).
 *
 * Used by the reference analysis: a seek per sample is slow (≈ 0.15 s each) and only
 * gives a few samples per second; decoding the whole file once gives every frame at its
 * real rate, so cuts land on the exact frame and fast transitions (a slide that settles
 * in 4 frames, a 2-frame flash) are measured instead of missed.
 *
 * Only the container is parsed here (sample table of the video track + codec config);
 * the decoder does the rest. Returns false when the file / codec is not supported so the
 * caller can fall back to seeking.
 */

interface Sample { off: number; size: number; cts: number; dur: number; key: boolean }
interface Track { codec: string; description?: Uint8Array; timescale: number; width: number; height: number; samples: Sample[] }

const typeAt = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3])

function boxes(b: Uint8Array, dv: DataView, a: number, e: number): { t: string; s: number; e: number }[] {
  const out: { t: string; s: number; e: number }[] = []
  let o = a
  while (o + 8 <= e) {
    let size = dv.getUint32(o); const t = typeAt(b, o + 4); let hdr = 8
    if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16 } else if (size === 0) size = e - o
    if (size < hdr || o + size > e) break
    out.push({ t, s: o + hdr, e: o + size })
    o += size
  }
  return out
}

const hex2 = (n: number) => n.toString(16).padStart(2, '0')

/** RFC 6381 codec string for an hvcC box payload. */
function hevcCodec(p: Uint8Array, fourcc: string): string {
  const profileSpace = (p[1] >> 6) & 3, tier = (p[1] >> 5) & 1, profile = p[1] & 31
  let compat = (p[2] << 24) | (p[3] << 16) | (p[4] << 8) | p[5]
  // compatibility flags are written bit-reversed
  let rev = 0; for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1 }
  const level = p[12]
  const cons: number[] = [p[6], p[7], p[8], p[9], p[10], p[11]]
  while (cons.length && cons[cons.length - 1] === 0) cons.pop()
  return `${fourcc}.${['', 'A', 'B', 'C'][profileSpace]}${profile}.${(rev >>> 0).toString(16)}.${tier ? 'H' : 'L'}${level}${cons.map(c => '.' + c.toString(16).toUpperCase()).join('')}`
}

function parseMp4(buf: ArrayBuffer): Track | null {
  const b = new Uint8Array(buf), dv = new DataView(buf)
  const top = boxes(b, dv, 0, b.length)
  const moov = top.find(x => x.t === 'moov'); if (!moov) return null
  for (const trak of boxes(b, dv, moov.s, moov.e).filter(x => x.t === 'trak')) {
    const mdia = boxes(b, dv, trak.s, trak.e).find(x => x.t === 'mdia'); if (!mdia) continue
    const mk = boxes(b, dv, mdia.s, mdia.e)
    const hdlr = mk.find(x => x.t === 'hdlr'); if (!hdlr || typeAt(b, hdlr.s + 8) !== 'vide') continue
    const mdhd = mk.find(x => x.t === 'mdhd'); if (!mdhd) continue
    const timescale = dv.getUint32(mdhd.s + (b[mdhd.s] === 1 ? 20 : 12))
    const minf = mk.find(x => x.t === 'minf'); if (!minf) continue
    const stbl = boxes(b, dv, minf.s, minf.e).find(x => x.t === 'stbl'); if (!stbl) continue
    const st = boxes(b, dv, stbl.s, stbl.e)
    const get = (t: string) => st.find(x => x.t === t)
    const stsd = get('stsd'), stsz = get('stsz'), stsc = get('stsc'), stts = get('stts')
    const stco = get('stco'), co64 = get('co64'), ctts = get('ctts'), stss = get('stss')
    if (!stsd || !stsz || !stsc || !stts || !(stco || co64)) continue
    // sample entry
    const entry = boxes(b, dv, stsd.s + 8, stsd.e)[0]; if (!entry) continue
    const fourcc = entry.t
    const width = dv.getUint16(entry.s + 24), height = dv.getUint16(entry.s + 26)
    const kids = boxes(b, dv, entry.s + 78, entry.e)
    let codec = '', description: Uint8Array | undefined
    if (fourcc === 'avc1' || fourcc === 'avc3') {
      const c = kids.find(x => x.t === 'avcC'); if (!c) continue
      description = b.slice(c.s, c.e)
      codec = `${fourcc}.${hex2(b[c.s + 1])}${hex2(b[c.s + 2])}${hex2(b[c.s + 3])}`
    } else if (fourcc === 'hvc1' || fourcc === 'hev1') {
      const c = kids.find(x => x.t === 'hvcC'); if (!c) continue
      description = b.slice(c.s, c.e)
      codec = hevcCodec(b.subarray(c.s, c.e), fourcc)
    } else if (fourcc === 'vp09') {
      const c = kids.find(x => x.t === 'vpcC'); if (!c) continue
      const p = b.subarray(c.s + 4, c.e)
      codec = `vp09.${hex2(p[0])}.${hex2(p[1])}.${hex2(p[2] >> 4)}`
    } else if (fourcc === 'av01') {
      const c = kids.find(x => x.t === 'av1C'); if (!c) continue
      const p = b.subarray(c.s, c.e)
      const profile = p[1] >> 5, level = p[1] & 31, tierHi = p[2] >> 7, hbd = (p[2] >> 6) & 1, twelve = (p[2] >> 5) & 1
      codec = `av01.${profile}.${String(level).padStart(2, '0')}${tierHi ? 'H' : 'M'}.${hbd ? (twelve ? 12 : 10) : 8}`
      description = p.slice()
    } else continue
    // sample sizes
    const constSize = dv.getUint32(stsz.s + 4), count = dv.getUint32(stsz.s + 8)
    const sizes = new Array<number>(count)
    for (let i = 0; i < count; i++) sizes[i] = constSize || dv.getUint32(stsz.s + 12 + i * 4)
    // chunk offsets
    const chunks: number[] = []
    if (stco) { const n = dv.getUint32(stco.s + 4); for (let i = 0; i < n; i++) chunks.push(dv.getUint32(stco.s + 8 + i * 4)) }
    else { const n = dv.getUint32(co64!.s + 4); for (let i = 0; i < n; i++) chunks.push(Number(dv.getBigUint64(co64!.s + 8 + i * 8))) }
    // sample → chunk
    const sc: { first: number; per: number }[] = []
    { const n = dv.getUint32(stsc.s + 4); for (let i = 0; i < n; i++) sc.push({ first: dv.getUint32(stsc.s + 8 + i * 12) - 1, per: dv.getUint32(stsc.s + 12 + i * 12) }) }
    const offs = new Array<number>(count)
    let si = 0
    for (let ci = 0; ci < chunks.length && si < count; ci++) {
      let e = 0; while (e + 1 < sc.length && sc[e + 1].first <= ci) e++
      let o = chunks[ci]
      for (let k = 0; k < sc[e].per && si < count; k++) { offs[si] = o; o += sizes[si]; si++ }
    }
    // decode times
    const dts = new Array<number>(count), durs = new Array<number>(count)
    { const n = dv.getUint32(stts.s + 4); let t = 0, i = 0; for (let j = 0; j < n; j++) { const c = dv.getUint32(stts.s + 8 + j * 8), d = dv.getUint32(stts.s + 12 + j * 8); for (let k = 0; k < c && i < count; k++) { dts[i] = t; durs[i] = d; t += d; i++ } } }
    // composition offsets
    const cto = new Array<number>(count).fill(0)
    if (ctts) { const ver = b[ctts.s]; const n = dv.getUint32(ctts.s + 4); let i = 0; for (let j = 0; j < n; j++) { const c = dv.getUint32(ctts.s + 8 + j * 8); const o = ver === 1 ? dv.getInt32(ctts.s + 12 + j * 8) : dv.getUint32(ctts.s + 12 + j * 8); for (let k = 0; k < c && i < count; k++) cto[i++] = o } }
    // sync samples (no stss = every sample is a key frame)
    const keys = new Set<number>()
    if (stss) { const n = dv.getUint32(stss.s + 4); for (let i = 0; i < n; i++) keys.add(dv.getUint32(stss.s + 8 + i * 4) - 1) }
    const samples: Sample[] = []
    for (let i = 0; i < count; i++) {
      if (offs[i] === undefined || offs[i] + sizes[i] > b.length) break
      samples.push({ off: offs[i], size: sizes[i], cts: dts[i] + cto[i], dur: durs[i], key: stss ? keys.has(i) : true })
    }
    if (!samples.length || !timescale) continue
    return { codec, description, timescale, width, height, samples }
  }
  return null
}

export interface DecodedFrame { index: number; time: number }

/**
 * Decode every video frame of `blob` in presentation order. `onFrame` receives the
 * VideoFrame (it must NOT keep it: it is closed right after) and its time in seconds
 * from the first presented frame. Returns the number of frames, or 0 when this file
 * cannot be decoded this way (caller falls back to seeking).
 */
export async function decodeAllFrames(
  blob: Blob,
  onFrame: (frame: VideoFrame, time: number, index: number) => void,
  opts: { isCancelled?: () => boolean; onProgress?: (p: number) => void; maxBytes?: number } = {},
): Promise<{ count: number; fps: number; width: number; height: number }> {
  const none = { count: 0, fps: 0, width: 0, height: 0 }
  if (typeof VideoDecoder === 'undefined' || blob.size > (opts.maxBytes ?? 700 * 1024 * 1024)) return none
  let tr: Track | null = null
  let buf: ArrayBuffer
  try { buf = await blob.arrayBuffer(); tr = parseMp4(buf) } catch { return none }
  if (!tr) return none
  const cfg: VideoDecoderConfig = { codec: tr.codec, codedWidth: tr.width, codedHeight: tr.height, ...(tr.description ? { description: tr.description } : {}) }
  try { const s = await VideoDecoder.isConfigSupported(cfg); if (!s.supported) return none } catch { return none }
  const data = new Uint8Array(buf)
  const ts = tr.timescale
  // presentation order → index; the first presented frame is time 0
  const ctsSorted = tr.samples.map(s => s.cts).sort((a, b) => a - b)
  const t0 = ctsSorted[0]
  const durMode = (() => { const m = new Map<number, number>(); for (const s of tr!.samples) m.set(s.dur, (m.get(s.dur) || 0) + 1); let best = 0, bc = 0; for (const [d, c] of m) if (c > bc && d > 0) { bc = c; best = d } return best })()
  const fps = durMode ? ts / durMode : 30
  let produced = 0, failed: unknown = null
  const dec = new VideoDecoder({
    output: f => {
      try {
        const t = (f.timestamp / 1e6)
        const idx = Math.round(t * fps)
        onFrame(f, t, idx)
      } catch (e) { failed = e }
      finally { f.close(); produced++ }
    },
    error: e => { failed = e },
  })
  try { dec.configure(cfg) } catch { return none }
  const total = tr.samples.length
  for (let i = 0; i < total; i++) {
    if (failed) break
    if (opts.isCancelled?.()) { try { dec.close() } catch { /* closed */ } throw new Error('Cancelled') }
    const s = tr.samples[i]
    while (dec.decodeQueueSize > 12 && !failed) await new Promise(r => setTimeout(r, 1))
    try {
      dec.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: Math.round((s.cts - t0) / ts * 1e6), duration: Math.round(s.dur / ts * 1e6), data: data.subarray(s.off, s.off + s.size) }))
    } catch (e) { failed = e; break }
    if (i % 30 === 0) { opts.onProgress?.(produced / total); await new Promise(r => setTimeout(r, 0)) }
  }
  try { if (!failed) await dec.flush() } catch (e) { failed = failed || e }
  try { dec.close() } catch { /* closed */ }
  if (failed || produced < total * 0.9) return none
  return { count: produced, fps, width: tr.width, height: tr.height }
}
