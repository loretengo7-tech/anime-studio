/**
 * ANIME STUDIO — LUT library.
 *
 * .cube files can be several MB, so they are NOT stored inside the project
 * (every undo step copies the project). The project keeps { id, name,
 * intensity } in composition.lut; the cube text lives here, in memory and in
 * IndexedDB, so the preview, the exporter and a reloaded project all find it.
 */

const DB_NAME = 'animestudio-luts'
const STORE = 'luts'
const mem = new Map<string, string>()
const pending = new Map<string, Promise<string | null>>()
const listeners = new Set<() => void>()

function openDb(): Promise<IDBDatabase | null> {
  return new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null)
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE) }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch { resolve(null) }
  })
}

/** Strip comments/blank lines so the stored text is as small as possible. */
export function compactCube(text: string): string {
  return text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).join('\n')
}

/** Store a cube; returns its id (content-based, so the same file is stored once). */
export async function putLut(cube: string): Promise<string> {
  const text = compactCube(cube)
  let h = 2166136261
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) }
  const id = 'lut_' + (h >>> 0).toString(36) + '_' + text.length.toString(36)
  mem.set(id, text)
  const db = await openDb()
  if (db) await new Promise<void>(res => {
    try {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(text, id)
      tx.oncomplete = () => res(); tx.onerror = () => res()
    } catch { res() }
  })
  return id
}

/** Synchronous lookup for the renderer; starts an async load on a miss. */
export function getLutSync(id: string): string | null {
  const hit = mem.get(id)
  if (hit) return hit
  if (!pending.has(id)) {
    pending.set(id, (async () => {
      const db = await openDb()
      if (!db) return null
      const text = await new Promise<string | null>(res => {
        try {
          const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(id)
          r.onsuccess = () => res(typeof r.result === 'string' ? r.result : null)
          r.onerror = () => res(null)
        } catch { res(null) }
      })
      if (text) { mem.set(id, text); listeners.forEach(f => f()) }
      return text
    })())
  }
  return null
}

/** Called when a LUT finishes loading from IndexedDB (the preview re-renders). */
export function onLutLoaded(f: () => void): () => void { listeners.add(f); return () => listeners.delete(f) }

/** Make sure a LUT is in memory before rendering (the exporter awaits this). */
export async function ensureLut(id: string): Promise<boolean> {
  if (getLutSync(id)) return true
  return !!(await pending.get(id))
}
