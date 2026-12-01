/**
 * ANIME STUDIO — in-app bug reports.
 *
 * Keeps the last errors the app hit (console errors, uncaught exceptions,
 * rejected promises) in a small ring buffer, scrubbed of tokens, so a report
 * carries what actually went wrong. Reports go to the `bug_reports` table
 * (RLS: users insert their own, staff read all); if that fails (offline, not
 * signed in, table missing) the user can save the report as a file instead.
 */
import { supabase } from '@/lib/account/account'

const MAX = 60
const ring: string[] = []
let installed = false
let crashListeners: ((msg: string) => void)[] = []

/** Remove anything that looks like a secret before it is stored or sent. */
export function scrub(text: string): string {
  return text
    .replace(/eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, '[jwt]')
    .replace(/\b(sk|pk|rk)[-_][A-Za-z0-9_-]{12,}/g, '[key]')
    .replace(/\b(Bearer|apikey|api_key|x-api-key|password|token)\b(["':=\s]+)[^\s"',}]+/gi, '$1$2[redacted]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
}

function push(kind: string, msg: string) {
  const line = `${new Date().toISOString().slice(11, 19)} ${kind}: ${scrub(msg).slice(0, 600)}`
  ring.push(line)
  if (ring.length > MAX) ring.shift()
}

/** Start recording errors (idempotent). */
export function installErrorCapture() {
  if (installed || typeof window === 'undefined') return
  installed = true
  const orig = console.error.bind(console)
  console.error = (...args: unknown[]) => {
    try { push('error', args.map(a => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')) } catch { /* never break logging */ }
    orig(...args)
  }
  window.addEventListener('error', e => {
    const msg = `${e.message} @ ${(e.filename || '').split('/').pop()}:${e.lineno}`
    push('uncaught', msg)
    crashListeners.forEach(f => f(msg))
  })
  window.addEventListener('unhandledrejection', e => {
    const r = e.reason
    push('rejection', r instanceof Error ? `${r.name}: ${r.message}` : String(r))
  })
}

/** Called when an uncaught error happens (the UI offers to send a report). */
export function onCrash(f: (msg: string) => void): () => void {
  crashListeners.push(f)
  return () => { crashListeners = crashListeners.filter(x => x !== f) }
}

export function recentErrors(): string { return ring.join('\n') }

export function systemInfo(): Record<string, unknown> {
  if (typeof window === 'undefined') return {}
  const nav = navigator as Navigator & { deviceMemory?: number }
  let gpu = ''
  try {
    const gl = document.createElement('canvas').getContext('webgl')
    const ext = gl?.getExtension('WEBGL_debug_renderer_info')
    gpu = ext && gl ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : ''
  } catch { /* ignore */ }
  const desk = (window as unknown as { animeStudioDesktop?: { platform: string } }).animeStudioDesktop
  return {
    desktop: !!desk, os: desk?.platform ?? nav.platform, ua: nav.userAgent.slice(0, 200),
    cores: nav.hardwareConcurrency, memoryGB: nav.deviceMemory ?? null, gpu: gpu.slice(0, 160),
    screen: `${screen.width}x${screen.height}@${window.devicePixelRatio}`, lang: nav.language,
  }
}

/** Small JPEG of the composition viewer (the first large canvas), or null. */
export function viewerScreenshot(): string | null {
  try {
    const canvases = [...document.querySelectorAll('canvas')].filter(c => c.width >= 200 && c.height >= 100)
    const src = canvases.sort((a, b) => b.width * b.height - a.width * a.height)[0]
    if (!src) return null
    const w = Math.min(960, src.width), h = Math.round(src.height * (w / src.width))
    const c = document.createElement('canvas'); c.width = w; c.height = h
    c.getContext('2d')!.drawImage(src, 0, 0, w, h)
    const url = c.toDataURL('image/jpeg', 0.7)
    return url.length < 590000 ? url : c.toDataURL('image/jpeg', 0.45)
  } catch { return null }
}

export interface BugReport {
  description: string
  app_version: string
  platform: string
  system_info: Record<string, unknown>
  recent_errors: string
  screenshot: string | null
}

export function buildReport(description: string, withScreenshot: boolean, appVersion: string): BugReport {
  const info = systemInfo()
  return {
    description: description.trim().slice(0, 4000),
    app_version: appVersion.slice(0, 40),
    platform: String(info.desktop ? `desktop-${info.os}` : 'web').slice(0, 40),
    system_info: info,
    recent_errors: recentErrors().slice(-20000),
    screenshot: withScreenshot ? viewerScreenshot() : null,
  }
}

/** Send to the server. Throws with a readable message when it can't. */
export async function sendReport(r: BugReport): Promise<void> {
  const { data } = await supabase.auth.getSession()
  const uid = data.session?.user.id
  if (!uid) throw new Error('Sign in (Settings › Account) to send reports — or save the report as a file.')
  const { error } = await supabase.from('bug_reports').insert({ user_id: uid, ...r })
  if (error) throw new Error(error.message || 'Could not send the report')
}

/** Fallback: download the report as JSON (to attach in Discord / email). */
export function saveReportFile(r: BugReport) {
  const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `animestudio-bug-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 4000)
}
