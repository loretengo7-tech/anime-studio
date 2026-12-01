'use client'
/**
 * ANIME STUDIO — "Report a problem": description + optional viewer screenshot
 * + system info + the last internal errors, sent to the team.
 */
import { useState } from 'react'
import { Bug, Loader2, Download, Check } from 'lucide-react'
import { buildReport, sendReport, saveReportFile, recentErrors, systemInfo } from '@/lib/support/bugReport'
import { APP_VERSION } from '@/lib/version'
import { useEditorStore } from '@/lib/store/editorStore'

export function BugReportDialog({ crash, onClose }: { crash?: string | null; onClose: () => void }) {
  const toast = useEditorStore(s => s.toast)
  const [text, setText] = useState(crash ? `The app showed an error (${crash.slice(0, 160)}).\nWhat I was doing: ` : '')
  const [shot, setShot] = useState(true)
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const errors = recentErrors()
  const info = systemInfo()

  const send = async () => {
    if (text.trim().length < 3) { setErr('Describe what happened first.'); return }
    setBusy(true); setErr(null)
    try {
      await sendReport(buildReport(text, shot, APP_VERSION))
      setSent(true)
      toast({ kind: 'success', title: 'Report sent — thank you!', detail: 'The team will look at it.' })
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }

  if (sent) return (
    <div className="p-5 w-[440px] max-w-full text-[12px] text-zinc-300">
      <div className="flex items-center gap-2 text-emerald-300 font-semibold"><Check size={15} /> Report sent</div>
      <p className="mt-2 text-zinc-400">Thanks! Reports with steps to reproduce get fixed fastest.</p>
      <button className="mt-3 gbtn px-3 py-1.5 rounded" onClick={onClose}>Close</button>
    </div>
  )

  return (
    <div className="p-4 w-[480px] max-w-full text-[12px] text-zinc-300 space-y-2.5">
      <div className="flex items-center gap-2 text-zinc-100 font-semibold"><Bug size={15} className="text-violet-300" /> Report a problem</div>
      <textarea className="ginput w-full h-28 p-2 text-[12px] leading-5" autoFocus value={text} onChange={e => setText(e.target.value)}
        placeholder="What happened, and what were you doing? (e.g. &quot;Export stops at 40% when the clip has Motion Blur&quot;)" maxLength={4000} />
      <label className="flex items-center gap-2"><input type="checkbox" checked={shot} onChange={e => setShot(e.target.checked)} /> Include a screenshot of the composition viewer</label>
      <details className="text-[11px] text-zinc-500">
        <summary className="cursor-pointer">What else is sent</summary>
        <div className="mt-1">App {APP_VERSION} · {String(info.desktop ? `desktop (${info.os})` : 'browser')} · GPU {String(info.gpu || '?')} · {String(info.cores ?? '?')} cores</div>
        <div className="mt-1">Last internal errors ({errors ? errors.split('\n').length : 0}) — passwords, tokens and emails are removed:</div>
        <pre className="mt-1 max-h-28 overflow-auto as-scroll whitespace-pre-wrap text-[10px] bg-black/30 p-1.5 rounded">{errors || 'none'}</pre>
      </details>
      {err && <div className="text-red-300 text-[11px]">{err}</div>}
      <div className="flex gap-2 pt-1">
        <button className="gbtn gbtn-accent px-3 py-1.5 rounded flex items-center gap-1.5" disabled={busy} onClick={() => void send()}>
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Bug size={13} />} Send report
        </button>
        <button className="gbtn px-3 py-1.5 rounded flex items-center gap-1.5" onClick={() => saveReportFile(buildReport(text || '(no description)', shot, APP_VERSION))}>
          <Download size={13} /> Save as file
        </button>
        <button className="gbtn px-3 py-1.5 rounded ml-auto" onClick={onClose}>Cancel</button>
      </div>
    </div>
  )
}
