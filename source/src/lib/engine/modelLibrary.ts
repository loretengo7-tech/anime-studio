/**
 * ANIME STUDIO — 3D model library (IndexedDB). glb / gltf / obj files imported
 * into 3D Scene layers live here (keyed by id) so projects reopen with them.
 */
import { uid } from './types'

const DB = 'as-models', STORE = 'models'
function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE) }
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })
}
export interface StoredModel { id: string; name: string; ext: 'glb' | 'gltf' | 'obj'; data: ArrayBuffer }

export async function saveModelFile(file: File): Promise<StoredModel> {
  const ext = (file.name.split('.').pop() ?? '').toLowerCase()
  if (ext !== 'glb' && ext !== 'gltf' && ext !== 'obj') throw new Error('Formato no soportado: usá .glb, .gltf o .obj')
  const m: StoredModel = { id: uid('mdl'), name: file.name, ext, data: await file.arrayBuffer() }
  const db = await open()
  await new Promise<void>((res, rej) => { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).put(m, m.id); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error) })
  return m
}

const mem = new Map<string, Promise<StoredModel | null>>()
export function loadModel(id: string): Promise<StoredModel | null> {
  let p = mem.get(id)
  if (!p) {
    p = open().then(db => new Promise<StoredModel | null>(res => {
      const r = db.transaction(STORE).objectStore(STORE).get(id)
      r.onsuccess = () => res((r.result as StoredModel) ?? null)
      r.onerror = () => res(null)
    })).catch(() => null)
    mem.set(id, p)
  }
  return p
}

export async function listModels(): Promise<{ id: string; name: string }[]> {
  try {
    const db = await open()
    return await new Promise(res => {
      const r = db.transaction(STORE).objectStore(STORE).getAll()
      r.onsuccess = () => res(((r.result as StoredModel[]) ?? []).map(m => ({ id: m.id, name: m.name })))
      r.onerror = () => res([])
    })
  } catch { return [] }
}
