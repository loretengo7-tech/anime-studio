'use client'
/** User-customizable app look: accent, palette, background image + panel opacity. */
export type Appearance = {
  accent: string; palette: string; bgImage: string | null; panelOpacity: number; blur: number
  /** background is a video stored in IndexedDB (bgImage = "idb:video") */
  bgKind?: 'image' | 'video'
  bgX?: number; bgY?: number; bgScale?: number; bgRotate?: number; bgOpacity?: number; bgFit?: 'cover' | 'contain' | 'fill'; bgDim?: number
}
export const PALETTES: Record<string, { name: string; bg: string; panel: string; panel2: string; panel3: string; inset: string }> = {
  default: { name: 'Noche violeta', bg: '#18161d', panel: '#211e27', panel2: '#28252f', panel3: '#312d3a', inset: '#16141a' },
  sakura: { name: 'Sakura', bg: '#1d1519', panel: '#271c22', panel2: '#30232a', panel3: '#3b2b34', inset: '#170f13' },
  ocean: { name: 'Océano', bg: '#11171f', panel: '#18202b', panel2: '#1e2835', panel3: '#273444', inset: '#0d131a' },
  forest: { name: 'Bosque', bg: '#131a16', panel: '#1a231d', panel2: '#212c25', panel3: '#2a382f', inset: '#0e1410' },
  ember: { name: 'Brasa', bg: '#1c1512', panel: '#261c18', panel2: '#2f231e', panel3: '#3b2c26', inset: '#16100d' },
  mono: { name: 'Gris AE', bg: '#1a1a1a', panel: '#232323', panel2: '#2a2a2a', panel3: '#333333', inset: '#161616' },
}
export const ACCENTS = ['#8b5cf6', '#ec4899', '#ef4444', '#f59e0b', '#22c55e', '#06b6d4', '#3b82f6', '#e5e7eb']
const KEY = 'as-appearance-v1'
export const DEF_APPEARANCE: Appearance = { accent: '#8b5cf6', palette: 'default', bgImage: null, panelOpacity: 0.82, blur: 0, bgKind: 'image', bgX: 0, bgY: 0, bgScale: 1, bgRotate: 0, bgOpacity: 1, bgFit: 'cover', bgDim: 0 }
const DEF = DEF_APPEARANCE

export function loadAppearance(): Appearance {
  try { const r = localStorage.getItem(KEY); if (r) return { ...DEF, ...JSON.parse(r) } } catch { /* ignore */ }
  return { ...DEF }
}
export function saveAppearance(a: Appearance) {
  try { localStorage.setItem(KEY, JSON.stringify(a)) } catch { /* quota: drop image */
    try { localStorage.setItem(KEY, JSON.stringify({ ...a, bgImage: null })) } catch { /* ignore */ }
  }
  applyAppearance(a)
}
function rgba(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`
}
export function applyAppearance(a: Appearance = loadAppearance()) {
  if (typeof document === 'undefined') return
  const r = document.documentElement.style
  const p = PALETTES[a.palette] ?? PALETTES.default
  const op = a.bgImage ? a.panelOpacity : 1
  r.setProperty('--ae-accent', a.accent)
  r.setProperty('--ae-accent-2', a.accent)
  r.setProperty('--ae-accent-dim', rgba(a.accent, 0.18))
  r.setProperty('--ae-bg', a.bgImage ? 'transparent' : p.bg)
  r.setProperty('--ae-viewer', a.bgImage ? 'transparent' : '#161616')
  r.setProperty('--ae-panel', rgba(p.panel, op))
  r.setProperty('--ae-panel-2', rgba(p.panel2, op))
  r.setProperty('--ae-panel-3', rgba(p.panel3, Math.min(1, op + 0.1)))
  r.setProperty('--ae-inset', rgba(p.inset, Math.min(1, op + 0.1)))
  let layer = document.getElementById('as-bg-layer') as HTMLDivElement | null
  if (a.bgImage) {
    if (!layer) {
      layer = document.createElement('div'); layer.id = 'as-bg-layer'
      Object.assign(layer.style, { position: 'fixed', inset: '0', zIndex: '-1', overflow: 'hidden', pointerEvents: 'none' })
      document.body.prepend(layer)
    }
    const isVideo = a.bgKind === 'video'
    let media = layer.firstElementChild as HTMLImageElement | HTMLVideoElement | null
    if (!media || (isVideo ? media.tagName !== 'VIDEO' : media.tagName !== 'IMG')) {
      layer.innerHTML = ''
      if (isVideo) {
        const v = document.createElement('video')
        v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true
        media = v
        void loadBgVideoUrl().then(u => { if (u) { v.src = u; void v.play().catch(() => {}) } })
      } else media = document.createElement('img')
      layer.appendChild(media)
    }
    if (!isVideo && (media as HTMLImageElement).src !== a.bgImage) (media as HTMLImageElement).src = a.bgImage
    Object.assign(media.style, {
      position: 'absolute', inset: '0', width: '100%', height: '100%', objectFit: a.bgFit ?? 'cover',
      transform: `translate(${a.bgX ?? 0}%, ${a.bgY ?? 0}%) scale(${a.bgScale ?? 1}) rotate(${a.bgRotate ?? 0}deg)`,
      opacity: String(a.bgOpacity ?? 1), filter: [a.blur ? `blur(${a.blur}px)` : '', a.bgDim ? `brightness(${1 - a.bgDim})` : ''].join(' ').trim(),
    })
    document.body.style.background = p.bg
  } else { layer?.remove(); document.body.style.background = '' }
}

// ---- background video (too big for localStorage → IndexedDB)
const VDB = 'as-appearance-media'
function vdb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => { const r = indexedDB.open(VDB, 1); r.onupgradeneeded = () => r.result.createObjectStore('m'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
}
let bgVideoUrl: string | null = null
export async function saveBgVideo(file: File): Promise<void> {
  if (file.size > 400 * 1024 * 1024) throw new Error('El video es muy pesado (máx. 400 MB)')
  const db = await vdb()
  await new Promise<void>((res, rej) => { const tx = db.transaction('m', 'readwrite'); tx.objectStore('m').put(file, 'video'); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error) })
  if (bgVideoUrl) URL.revokeObjectURL(bgVideoUrl)
  bgVideoUrl = null
  document.getElementById('as-bg-layer')?.remove()
}
async function loadBgVideoUrl(): Promise<string | null> {
  if (bgVideoUrl) return bgVideoUrl
  try {
    const db = await vdb()
    const blob = await new Promise<Blob | null>(res => { const r = db.transaction('m').objectStore('m').get('video'); r.onsuccess = () => res((r.result as Blob) ?? null); r.onerror = () => res(null) })
    if (!blob) return null
    bgVideoUrl = URL.createObjectURL(blob)
    return bgVideoUrl
  } catch { return null }
}
/** Downscale an uploaded image so it fits in localStorage. */
export async function fileToBg(file: File): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url })
    const s = Math.min(1, 1920 / Math.max(img.width, img.height))
    const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s)
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height)
    return c.toDataURL('image/jpeg', 0.85)
  } finally { URL.revokeObjectURL(url) }
}
