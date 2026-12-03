// AnimeStudio — admin panel API (Supabase Edge Function "admin")
//
// Every request, in this order:
//   1. the token is checked with Supabase Auth (signature, user, not expired)
//   2. admin_gate (SQL): rank in `profiles` is owner/admin and not expired, user not banned,
//      2FA done (aal2), the login session still exists, the admin session is not idle (15 min)
//      nor older than 8 h; a new admin session needs a 2FA code from the last 15 minutes
//   3. the action is in the list allowed for that rank (owner-only: roles, prices, refunds)
//   4. admin_query / admin_exec (SQL) check the rank AGAIN, apply the rules of each action and
//      write the audit log in the same transaction
// The service role key only lives here (platform secret); the browser never sees it.
import { createClient } from 'jsr:@supabase/supabase-js@2'

const REPO = 'loretengo7-tech/anime-studio'
const ORIGINS = new Set([
  'https://animestudio.online', 'https://www.animestudio.online',
  'http://localhost:8787', 'http://127.0.0.1:8787',
  ...(Deno.env.get('ADMIN_ORIGINS') ?? '').split(',').map(s => s.trim()).filter(Boolean),
])

const QUERIES = new Set(['overview', 'users', 'user', 'subscriptions', 'staff', 'bugs', 'bug', 'limits', 'prices', 'audit', 'releases'])
const ACTIONS: Record<string, 'admin' | 'owner'> = {
  grant_plan: 'admin', revoke_grant: 'admin', ban_user: 'admin', unban_user: 'admin',
  set_user_limits: 'admin', set_rank_limits: 'admin', bug_update: 'admin',
  discount_save: 'admin', discount_end: 'admin', cancel_subscription: 'admin',
  set_role: 'owner', set_price: 'owner', refund: 'owner',
}

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
})

function claimsOf(token: string): { session_id?: string; aal?: string } {
  try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)))) }
  catch { return {} }
}

Deno.serve(async req => {
  const origin = req.headers.get('Origin')
  if (origin && !ORIGINS.has(origin)) return new Response('forbidden origin', { status: 403 })
  const cors: Record<string, string> = origin ? {
    'Access-Control-Allow-Origin': origin, Vary: 'Origin',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Max-Age': '600',
  } : {}
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
    status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' })

  // 1. who is calling
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const { data: u, error: uErr } = await db.auth.getUser(token)
  const user = u?.user
  if (uErr || !user) return json(401, { error: 'not_signed_in', message: 'Entrá con tu cuenta.' })
  const claims = claimsOf(token)

  const raw = await req.text()
  if (raw.length > 64_000) return json(413, { error: 'too_large' })
  let body: { op?: string; name?: string; args?: Record<string, unknown> }
  try { body = JSON.parse(raw) } catch { return json(400, { error: 'bad_json' }) }
  const op = body.op ?? ''
  const name = String(body.name ?? '')
  const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {}
  const ctx = {
    actor: user.id,
    ip: (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || null,
    ua: (req.headers.get('user-agent') ?? '').slice(0, 300),
  }

  // 2. rank + 2FA + inactivity (server side, every request)
  const { data: gate, error: gErr } = await db.rpc('admin_gate', {
    p_ctx: ctx, p_session: claims.session_id ?? null, p_aal: claims.aal ?? null, p_end: op === 'logout',
  })
  if (gErr || !gate) { console.error('admin_gate', gErr); return json(500, { error: 'server', message: 'Error del servidor.' }) }
  if (gate.error) return json(gate.error === 'forbidden' ? 403 : 401, gate)
  if (op === 'logout') return json(200, { ok: true })
  if (op === 'hello') return json(200, { ok: true, gate })

  if (op === 'query') {
    if (!QUERIES.has(name)) return json(400, { error: 'unknown_query' })
    if (name === 'releases' && args.refresh) {
      const saved = await refreshReleases(ctx)
      if (saved.error) return json(502, { ...saved, gate })
    }
    const { data, error } = await db.rpc('admin_query', { p_ctx: ctx, p_query: name, p_args: args })
    if (error) { console.error('admin_query', name, error); return json(400, { error: 'query_failed', message: 'No se pudo leer. Revisá los datos.', gate }) }
    // reading someone's account details is logged too
    if (name === 'user' && !data?.error && isUuid(args.user_id)) await db.rpc('admin_log', { p_ctx: ctx, p_action: 'view_user', p_outcome: 'ok', p_target: args.user_id, p_details: {} })
    return json(data?.error ? (data.error === 'forbidden' ? 403 : 404) : 200, { ...data, gate })
  }

  if (op === 'exec') {
    // 3. permission matrix (the SQL checks it again)
    const need = ACTIONS[name]
    if (!need) return json(400, { error: 'unknown_action', message: 'Acción desconocida.' })
    if (need === 'owner' && gate.role !== 'owner') {
      await db.rpc('admin_log', { p_ctx: ctx, p_action: name, p_outcome: 'denied', p_target: typeof args.user_id === 'string' ? args.user_id : null, p_details: { why: 'owner only (function)' } })
      return json(403, { error: 'forbidden', message: 'Solo el owner puede hacer esto.', gate })
    }
    const { data, error } = await db.rpc('admin_exec', { p_ctx: ctx, p_action: name, p_args: args })
    if (error) {
      // the action was rolled back; leave a trace of the failed attempt
      console.error('admin_exec', name, error)
      await db.rpc('admin_log', { p_ctx: ctx, p_action: name, p_outcome: 'error', p_target: isUuid(args.user_id) ? args.user_id : null, p_details: { message: String(error.message).slice(0, 300) } })
      return json(400, { error: 'action_failed', message: 'No se pudo hacer. Revisá los datos.', gate })
    }
    const status = !data?.error ? 200 : data.error === 'forbidden' ? 403 : data.error === 'not_found' ? 404 : 400
    return json(status, { ...data, gate })
  }

  return json(400, { error: 'unknown_op' })
})

function isUuid(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
}

// downloads per release asset (GitHub Releases, tags desktop-vX.Y.Z), saved once per refresh
async function refreshReleases(ctx: Record<string, unknown>) {
  const gh = Deno.env.get('GITHUB_TOKEN')
  const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=50`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'animestudio-admin', ...(gh ? { Authorization: `Bearer ${gh}` } : {}) },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null)
  if (!r || !r.ok) return { error: 'github', message: r?.status === 403 ? 'GitHub limitó las consultas, probá en un rato.' : 'No se pudo leer GitHub.' }
  const list = await r.json() as { tag_name: string; published_at: string | null; draft: boolean; assets: { name: string; download_count: number }[] }[]
  const rows = new Map<string, { version: string; asset: string; downloads: number; published_at: string | null }>()
  for (const rel of list) {
    if (rel.draft || !/^desktop-v/.test(rel.tag_name)) continue
    for (const a of rel.assets ?? []) {
      if (!/\.(exe|zip|msi|dmg|AppImage|blockmap|yml)$/i.test(a.name) || /\.(blockmap|yml)$/i.test(a.name)) continue
      rows.set(`${rel.tag_name}|${a.name}`, { version: rel.tag_name, asset: a.name, downloads: a.download_count, published_at: rel.published_at })
    }
  }
  const { data, error } = await db.rpc('admin_exec', { p_ctx: ctx, p_action: 'save_releases', p_args: { rows: [...rows.values()] } })
  if (error || data?.error) return { error: 'save', message: 'No se pudieron guardar las descargas.' }
  return { ok: true }
}
