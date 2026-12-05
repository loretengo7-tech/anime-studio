#!/usr/bin/env node
/**
 * TWIXTOR PRO · Wiring automático para anime-studio
 * ==================================================
 * Aplica las 5 conexiones mínimas para que el efecto Twixtor Pro funcione.
 * TODO es ADITIVO o un cambio de nombre de función a otra de la MISMA firma;
 * no se borra ni se reescribe ninguna lógica existente.
 *
 *   Uso:    node scripts/apply-twixtor-pro.mjs
 *   Revert: node scripts/apply-twixtor-pro.mjs --revert
 *
 * Qué hace (idempotente — se puede correr 2 veces):
 *   1. desktop/preload.cjs   → 1 línea: puente IPC 'as:twixtor-rife'
 *   2. desktop/main.cjs      → 1 línea al final: require + register del handler
 *   3. Inspector.tsx         → "Analizar Motion Vectors" ahora construye
 *                              sesiones Twixtor Pro (mismo call-site)
 *   4. SpeedPanel.tsx        → bakeTwixtor ahora hornea con Twixtor Pro
 *   5. playback.ts           → al abrir proyecto se restauran las sesiones
 *                              Twixtor Pro de los clips marcados
 * Antes del primer apply guarda copias en .twixtor-pro-backup/.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REVERT = process.argv.includes('--revert')
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BACKUP = path.join(SRC, '.twixtor-pro-backup')

const FILES = {
  preload: path.join(SRC, 'desktop', 'preload.cjs'),
  main: path.join(SRC, 'desktop', 'main.cjs'),
  inspector: path.join(SRC, 'src', 'components', 'editor', 'Inspector.tsx'),
  speedpanel: path.join(SRC, 'src', 'components', 'editor', 'SpeedPanel.tsx'),
  playback: path.join(SRC, 'src', 'lib', 'engine', 'playback.ts'),
}

const PRELOAD_LINE = `  twixtorRife: payload => ipcRenderer.invoke('as:twixtor-rife', payload),`
const MAIN_LINE = `require('./twixtor-rife-main.cjs').register({ aiTools, runTool })`
const PLAYBACK_BODY = `if (doc && hasSmoothInterp(doc)) void import('./twixtorPro').then(m => m.restoreTwixtorProSessions(doc)) // TWIXTOR PRO`
const PLAYBACK_ANCHOR = `if (doc && hasSmoothInterp(doc)) ensureInterpSessions(doc)`
const PRELOAD_ANCHOR = `aiTools: () => ipcRenderer.invoke('as:ai-tools'),`

function read(p) { return fs.readFileSync(p, 'utf8') }
function write(p, c) { fs.writeFileSync(p, c) }
function ok(msg) { console.log(`  OK ${msg}`) }
function skip(msg) { console.log(`  -- ${msg} (ya estaba)`) }

function backup(rel, content) {
  fs.mkdirSync(BACKUP, { recursive: true })
  const b = path.join(BACKUP, rel.replaceAll('/', '__'))
  if (!fs.existsSync(b)) fs.writeFileSync(b, content)
}

function apply() {
  console.log(`TWIXTOR PRO — aplicando wiring en ${SRC}\n`)

  // 1) preload.cjs
  {
    const c = read(FILES.preload)
    if (c.includes(`'as:twixtor-rife'`)) skip('preload.cjs')
    else {
      backup('desktop/preload.cjs', c)
      if (!c.includes(PRELOAD_ANCHOR)) throw new Error('preload.cjs: no encontré el ancla aiTools (¿cambió el repo?)')
      write(FILES.preload, c.replace(PRELOAD_ANCHOR, `${PRELOAD_ANCHOR}\n${PRELOAD_LINE}`))
      ok('preload.cjs — puente twixtorRife agregado')
    }
  }

  // 2) main.cjs (1 línea al final; aiTools/runTool son function declarations → hoisted)
  {
    const c = read(FILES.main)
    if (c.includes('twixtor-rife-main.cjs')) skip('main.cjs')
    else {
      backup('desktop/main.cjs', c)
      write(FILES.main, c.replace(/\s*$/, `\n// TWIXTOR PRO: canal RIFE neuronal para el efecto Twixtor (aditivo)\n${MAIN_LINE}\n`))
      ok('main.cjs — handler as:twixtor-rife registrado')
    }
  }

  // 3) Inspector.tsx — el botón "Analizar Motion Vectors" construye Twixtor Pro
  {
    const c = read(FILES.inspector)
    if (c.includes('buildTwixtorProSession')) skip('Inspector.tsx')
    else {
      backup('src/components/editor/Inspector.tsx', c)
      let n = c.replace(
        `const { buildInterpSession } = await import('@/lib/engine/interpolation')`,
        `const { buildTwixtorProSession } = await import('@/lib/engine/twixtorPro')`)
      if (n === c) throw new Error('Inspector.tsx: no encontré el import dinámico de buildInterpSession')
      n = n.replaceAll('buildInterpSession(', 'buildTwixtorProSession(')
      write(FILES.inspector, n)
      ok('Inspector.tsx — Motion Vectors ahora usa el motor Twixtor Pro (misma firma)')
    }
  }

  // 4) SpeedPanel.tsx — el bake del Speed % hornea con Twixtor Pro
  {
    const c = read(FILES.speedpanel)
    if (c.includes('buildTwixtorProSession')) skip('SpeedPanel.tsx')
    else {
      backup('src/components/editor/SpeedPanel.tsx', c)
      const anchor = `import { buildInterpSession, getInterpSession, disposeInterpSession } from '@/lib/engine/interpolation'`
      if (!c.includes(anchor)) throw new Error('SpeedPanel.tsx: no encontré el import de interpolation')
      let n = c.replace(anchor, `${anchor}\nimport { buildTwixtorProSession } from '@/lib/engine/twixtorPro' // TWIXTOR PRO`)
      n = n.replace(/\bbuildInterpSession\(/, 'buildTwixtorProSession(') // solo el call-site (bakeTwixtor)
      write(FILES.speedpanel, n)
      ok('SpeedPanel.tsx — bakeTwixtor ahora hornea con Twixtor Pro')
    }
  }

  // 5) playback.ts — restaurar sesiones Twixtor Pro al abrir el proyecto
  {
    const c = read(FILES.playback)
    if (c.includes('restoreTwixtorProSessions')) skip('playback.ts')
    else {
      backup('src/lib/engine/playback.ts', c)
      if (!c.includes(PLAYBACK_ANCHOR)) throw new Error('playback.ts: no encontré el ancla ensureInterpSessions')
      // inserta respetando la indentación de la línea ancla
      const anchorLine = c.split('\n').find(l => l.includes(PLAYBACK_ANCHOR)) ?? ''
      const indent = (anchorLine.match(/^\s*/) ?? [''])[0]
      write(FILES.playback, c.replace(PLAYBACK_ANCHOR, `${PLAYBACK_ANCHOR}\n${indent}${PLAYBACK_BODY}`))
      ok('playback.ts — sesiones Twixtor Pro se restauran al abrir el proyecto')
    }
  }

  console.log('\nListo. El Twixtor Pro quedó conectado: abrí la app, agregá el efecto')
  console.log('"Twixtor (Time Warp)" y tocá "Analizar Motion Vectors" (PC usa RIFE 4.6).')
}

function restoreFromBackup(file, label) {
  const b = path.join(BACKUP, label.replaceAll('/', '__'))
  if (fs.existsSync(b)) { fs.copyFileSync(b, file); return true }
  return false
}

function revert() {
  console.log(`TWIXTOR PRO — revirtiendo wiring en ${SRC}\n`)
  if (restoreFromBackup(FILES.preload, 'desktop/preload.cjs')) ok('preload.cjs restaurado (backup)')
  else { const c = read(FILES.preload); write(FILES.preload, c.split('\n').filter(l => !l.includes('as:twixtor-rife')).join('\n')); ok('preload.cjs revertido') }
  if (restoreFromBackup(FILES.main, 'desktop/main.cjs')) ok('main.cjs restaurado (backup)')
  else { const c = read(FILES.main); write(FILES.main, c.split('\n').filter(l => !l.includes('twixtor-rife-main.cjs')).join('\n')); ok('main.cjs revertido') }
  if (restoreFromBackup(FILES.inspector, 'src/components/editor/Inspector.tsx')) ok('Inspector.tsx restaurado (backup)')
  else { const c = read(FILES.inspector); write(FILES.inspector, c.replaceAll('buildTwixtorProSession', 'buildInterpSession').replace(`await import('@/lib/engine/twixtorPro')`, `await import('@/lib/engine/interpolation')`)); ok('Inspector.tsx revertido') }
  if (restoreFromBackup(FILES.speedpanel, 'src/components/editor/SpeedPanel.tsx')) ok('SpeedPanel.tsx restaurado (backup)')
  else { const c = read(FILES.speedpanel); write(FILES.speedpanel, c.split('\n').filter(l => !l.includes(`from '@/lib/engine/twixtorPro'`)).join('\n').replaceAll('buildTwixtorProSession', 'buildInterpSession')); ok('SpeedPanel.tsx revertido') }
  if (restoreFromBackup(FILES.playback, 'src/lib/engine/playback.ts')) ok('playback.ts restaurado (backup)')
  else { const c = read(FILES.playback); write(FILES.playback, c.split('\n').filter(l => !l.includes('restoreTwixtorProSessions')).join('\n')); ok('playback.ts revertido') }
  console.log('\nWiring removido. Los archivos del módulo (twixtorPro.ts / twixtorRife.ts)')
  console.log('siguen en el repo pero quedan sin conectar (no afectan la app).')
}

try { REVERT ? revert() : apply() } catch (e) {
  console.error(`\nERROR: ${e.message}`)
  console.error('  No se cambió nada a medias: cada paso es atómico y con backup en .twixtor-pro-backup/.')
  process.exit(1)
}
