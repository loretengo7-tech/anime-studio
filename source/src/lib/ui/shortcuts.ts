/**
 * ANIME STUDIO — customizable keyboard shortcuts (After Effects defaults).
 * The workspace keeps its AE key map; user bindings are applied as a REMAP layer:
 * pressing a custom combo replays the action's default combo, and a default combo
 * whose action was moved elsewhere is freed (like AE's Keyboard Shortcuts editor).
 */

export interface ShortcutDef { id: string; group: string; label: string; combo: string; key: string }

// combo = "Ctrl+Alt+Shift+<code>" (modifier order fixed), key = the KeyboardEvent.key it produces
const D = (group: string, id: string, label: string, combo: string, key: string): ShortcutDef => ({ id, group, label, combo, key })
export const SHORTCUTS: ShortcutDef[] = [
  D('Archivo', 'save', 'Guardar proyecto', 'Ctrl+KeyS', 's'),
  D('Archivo', 'saveAs', 'Descargar proyecto', 'Ctrl+Shift+KeyS', 'S'),
  D('Archivo', 'import', 'Importar archivo', 'Ctrl+KeyI', 'i'),
  D('Archivo', 'newComp', 'Nueva composición', 'Ctrl+KeyN', 'n'),
  D('Archivo', 'compSettings', 'Ajustes de composición', 'Ctrl+KeyK', 'k'),
  D('Archivo', 'export', 'Exportar / Render Queue', 'Ctrl+KeyM', 'm'),
  D('Edición', 'undo', 'Deshacer', 'Ctrl+KeyZ', 'z'),
  D('Edición', 'redo', 'Rehacer', 'Ctrl+Shift+KeyZ', 'Z'),
  D('Edición', 'copy', 'Copiar', 'Ctrl+KeyC', 'c'),
  D('Edición', 'cut', 'Cortar', 'Ctrl+KeyX', 'x'),
  D('Edición', 'paste', 'Pegar', 'Ctrl+KeyV', 'v'),
  D('Edición', 'duplicate', 'Duplicar capa', 'Ctrl+KeyD', 'd'),
  D('Edición', 'split', 'Dividir capa', 'Ctrl+Shift+KeyD', 'D'),
  D('Edición', 'selectAll', 'Seleccionar todo', 'Ctrl+KeyA', 'a'),
  D('Edición', 'deselect', 'Deseleccionar', 'Ctrl+Shift+KeyA', 'A'),
  D('Edición', 'delete', 'Borrar', 'Delete', 'Delete'),
  D('Capa', 'newSolid', 'Nuevo sólido', 'Ctrl+KeyY', 'y'),
  D('Capa', 'newAdjust', 'Nueva capa de ajuste', 'Ctrl+Alt+KeyY', 'y'),
  D('Capa', 'newNull', 'Nuevo null', 'Ctrl+Alt+Shift+KeyY', 'Y'),
  D('Capa', 'newText', 'Nueva capa de texto', 'Ctrl+Alt+Shift+KeyT', 'T'),
  D('Capa', 'newCamera', 'Nueva cámara', 'Ctrl+Alt+Shift+KeyC', 'C'),
  D('Capa', 'precompose', 'Pre-componer', 'Ctrl+Shift+KeyC', 'C'),
  D('Capa', 'timeRemap', 'Activar Time Remapping', 'Ctrl+Alt+KeyT', 't'),
  D('Capa', 'fitComp', 'Ajustar a la comp', 'Ctrl+Alt+KeyF', 'f'),
  D('Capa', 'fitWidth', 'Ajustar al ancho de la comp', 'Ctrl+Alt+Shift+KeyH', 'H'),
  D('Capa', 'fitHeight', 'Ajustar al alto de la comp', 'Ctrl+Alt+Shift+KeyG', 'G'),
  D('Capa', 'reverse', 'Invertir capa', 'Ctrl+Alt+KeyR', 'r'),
  D('Capa', 'clearFx', 'Quitar todos los efectos', 'Ctrl+Shift+KeyE', 'E'),
  D('Capa', 'trimIn', 'Recortar inicio al CTI', 'Alt+BracketLeft', '['),
  D('Capa', 'trimOut', 'Recortar final al CTI', 'Alt+BracketRight', ']'),
  D('Capa', 'moveIn', 'Mover inicio al CTI', 'BracketLeft', '['),
  D('Capa', 'moveOut', 'Mover final al CTI', 'BracketRight', ']'),
  D('Propiedades', 'revP', 'Mostrar Posición', 'KeyP', 'p'),
  D('Propiedades', 'revS', 'Mostrar Escala', 'KeyS', 's'),
  D('Propiedades', 'revR', 'Mostrar Rotación', 'KeyR', 'r'),
  D('Propiedades', 'revT', 'Mostrar Opacidad', 'KeyT', 't'),
  D('Propiedades', 'revA', 'Mostrar Anchor', 'KeyA', 'a'),
  D('Propiedades', 'revU', 'Mostrar animadas (U)', 'KeyU', 'u'),
  D('Propiedades', 'revE', 'Mostrar efectos', 'KeyE', 'e'),
  D('Propiedades', 'easy', 'Easy Ease', 'F9', 'F9'),
  D('Propiedades', 'hold', 'Keyframe Hold', 'Ctrl+Alt+KeyH', 'h'),
  D('Tiempo', 'play', 'Play / Pausa', 'Space', ' '),
  D('Tiempo', 'ram', 'RAM Preview', 'Numpad0', '0'),
  D('Tiempo', 'marker', 'Añadir marcador', 'NumpadMultiply', '*'),
  D('Tiempo', 'prevFrame', 'Frame anterior', 'PageUp', 'PageUp'),
  D('Tiempo', 'nextFrame', 'Frame siguiente', 'PageDown', 'PageDown'),
  D('Tiempo', 'start', 'Ir al inicio', 'Home', 'Home'),
  D('Tiempo', 'end', 'Ir al final', 'End', 'End'),
  D('Tiempo', 'prevKey', 'Keyframe anterior', 'KeyJ', 'j'),
  D('Tiempo', 'nextKey', 'Keyframe siguiente', 'KeyK', 'k'),
  D('Tiempo', 'layerIn', 'Ir al inicio de capa', 'KeyI', 'i'),
  D('Tiempo', 'layerOut', 'Ir al final de capa', 'KeyO', 'o'),
  D('Tiempo', 'waIn', 'Inicio de área de trabajo', 'KeyB', 'b'),
  D('Tiempo', 'waOut', 'Final de área de trabajo', 'KeyN', 'n'),
  D('Tiempo', 'waSel', 'Área de trabajo a la selección', 'Ctrl+Alt+KeyB', 'b'),
  D('Herramientas', 'toolSelect', 'Selección', 'KeyV', 'v'),
  D('Herramientas', 'toolHand', 'Mano', 'KeyH', 'h'),
  D('Herramientas', 'toolZoom', 'Zoom', 'KeyZ', 'z'),
  D('Herramientas', 'toolRotate', 'Rotación', 'KeyW', 'w'),
  D('Herramientas', 'toolAnchor', 'Pan Behind (anchor)', 'KeyY', 'y'),
  D('Herramientas', 'toolShape', 'Rectángulo / Elipse', 'KeyQ', 'q'),
  D('Herramientas', 'toolPen', 'Pluma', 'KeyG', 'g'),
  D('Herramientas', 'toolText', 'Texto', 'Ctrl+KeyT', 't'),
  D('Vista', 'zoomIn', 'Zoom visor +', 'Period', '.'),
  D('Vista', 'zoomOut', 'Zoom visor −', 'Comma', ','),
  D('Vista', 'zoomFit', 'Ajustar visor', 'Shift+Slash', '?'),
  D('Vista', 'maximize', 'Maximizar panel', 'Backquote', '`'),
  D('Vista', 'safe', 'Márgenes seguros', 'Quote', "'"),
  D('Vista', 'grid', 'Cuadrícula', "Ctrl+Quote", "'"),
]

const LS = 'as-shortcuts-v1'
let custom: Record<string, string> = {}
try { custom = JSON.parse(localStorage.getItem(LS) || '{}') ?? {} } catch { custom = {} }
const listeners = new Set<() => void>()

export const getBinding = (id: string) => custom[id] ?? SHORTCUTS.find(s => s.id === id)?.combo ?? ''
export const isCustom = (id: string) => id in custom
export function setBinding(id: string, combo: string | null) {
  const def = SHORTCUTS.find(s => s.id === id)
  if (!def) return
  if (combo === null || combo === def.combo) delete custom[id]
  else custom[id] = combo
  persist()
}
export function resetAll() { custom = {}; persist() }
function persist() { try { localStorage.setItem(LS, JSON.stringify(custom)) } catch { /* private mode */ } listeners.forEach(f => f()) }
export function subscribeShortcuts(f: () => void) { listeners.add(f); return () => { listeners.delete(f) } }

/** Actions (other than `id`) currently using `combo`. */
export function conflictsFor(combo: string, id?: string) {
  return SHORTCUTS.filter(s => s.id !== id && getBinding(s.id) === combo)
}

const MOD_CODES = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight'])
/** combo string for an event, or null for a bare modifier press */
export function comboOf(e: KeyboardEvent): string | null {
  if (MOD_CODES.has(e.code) || !e.code) return null
  return [(e.ctrlKey || e.metaKey) && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.code].filter(Boolean).join('+')
}
const NAMES: Record<string, string> = { BracketLeft: '[', BracketRight: ']', Quote: "'", Backquote: '`', Period: '.', Comma: ',', Slash: '/', Equal: '=', Minus: '-', NumpadMultiply: 'Num *', Space: 'Espacio', Delete: 'Supr', Backspace: 'Retroceso', Escape: 'Esc' }
export function prettyCombo(combo: string) {
  return combo.split('+').map(p => (p.startsWith('Key') ? p.slice(3) : p.startsWith('Digit') ? p.slice(5) : p.startsWith('Numpad') && p.length === 7 ? 'Num ' + p.slice(6) : NAMES[p] ?? p)).join('+')
}

function keyForCode(code: string, shift: boolean): string {
  if (code.startsWith('Key')) return shift ? code.slice(3) : code.slice(3).toLowerCase()
  if (code.startsWith('Digit')) return code.slice(5)
  const m: Record<string, string> = { Space: ' ', BracketLeft: '[', BracketRight: ']', Quote: "'", Backquote: '`', Period: '.', Comma: ',', Slash: shift ? '?' : '/', Equal: '=', Minus: '-', NumpadMultiply: '*', Numpad0: '0' }
  return m[code] ?? code
}

const synthetic = new WeakSet<KeyboardEvent>()
/**
 * Call first in the workspace keydown handler. Returns true when the event was
 * consumed (remapped & replayed, or a freed default combo).
 */
export function remapKeyEvent(e: KeyboardEvent): boolean {
  if (synthetic.has(e) || !Object.keys(custom).length) return false
  const combo = comboOf(e)
  if (!combo) return false
  const hit = SHORTCUTS.find(s => custom[s.id] === combo)
  if (hit) {
    e.preventDefault(); e.stopImmediatePropagation()
    const parts = hit.combo.split('+'), code = parts[parts.length - 1]
    const shiftKey = parts.includes('Shift')
    const ev = new KeyboardEvent('keydown', { key: hit.key || keyForCode(code, shiftKey), code, ctrlKey: parts.includes('Ctrl'), altKey: parts.includes('Alt'), shiftKey, bubbles: true, cancelable: true })
    synthetic.add(ev)
    window.dispatchEvent(ev)
    return true
  }
  // a default combo whose action was rebound elsewhere is free now
  if (SHORTCUTS.some(s => s.combo === combo && s.id in custom)) { e.preventDefault(); return true }
  return false
}
