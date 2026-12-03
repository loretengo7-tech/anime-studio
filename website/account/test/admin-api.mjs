// Pruebas del panel contra el Supabase REAL (Edge Function "admin", RLS, reglas en SQL).
//   NODE_USE_ENV_PROXY=1 USERS=panel-test-users.json STATE=state.json node test/admin-api.mjs <fase>
// fase 1: todo lo que no necesita tocar la base a mano; guarda las sesiones en STATE.
// fase 2: después de envejecer la sesión del admin por SQL (last_seen - 16 min) → tiene que cortarla.
// fase 3: después de envejecer el código 2FA (mfa_amr_claims - 16 min) de una sesión nueva → pide código otra vez.
import { createClient } from '@supabase/supabase-js'
import { createHmac } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const URL_ = 'https://wiowdniuhuilukmflvhp.supabase.co'
const KEY = 'sb_publishable_toiSHL6KD3IL0qqkS-mKFA_FoFvFu6m'
const FN = `${URL_}/functions/v1/admin`
const users = JSON.parse(readFileSync(process.env.USERS, 'utf8'))
const STATE = process.env.STATE
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {}
const phase = process.argv[2] ?? '1'

let pass = 0, fail = 0
function ok(cond, name, extra = '') {
  if (cond) { pass++; console.log(`  ✔ ${name}`) } else { fail++; console.log(`  ✘ ${name} ${extra}`) }
}

// TOTP (RFC 6238, SHA-1, 30 s, 6 dígitos)
function totp(secret, offset = 0) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const c of secret.replace(/=+$/, '').toUpperCase()) bits += alpha.indexOf(c).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30) + offset))
  const mac = createHmac('sha1', key).update(counter).digest()
  const o = mac[mac.length - 1] & 15
  return String(((mac.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0')
}

function client() {
  const mem = new Map()
  return createClient(URL_, KEY, { auth: { persistSession: true, autoRefreshToken: false, detectSessionInUrl: false,
    storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) } } })
}
async function login(who) {
  const c = client()
  const { error } = await c.auth.signInWithPassword({ email: users[who].email, password: users[who].password })
  if (error) throw new Error(`login ${who}: ${error.message}`)
  return c
}
async function call(c, op, name, args = {}, headers = {}) {
  const { data } = await c.auth.getSession()
  const r = await fetch(FN, { method: 'POST', headers: { Authorization: `Bearer ${data.session?.access_token}`, apikey: KEY, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ op, name, args }) })
  const j = await r.json().catch(() => ({}))
  return { status: r.status, ...j }
}
async function enroll(c) {
  const { data: l } = await c.auth.mfa.listFactors()
  const verified = (l?.totp ?? []).find((f) => f.status === 'verified')
  if (verified) throw new Error('ya tenía 2FA')
  const { data, error } = await c.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'test' })
  if (error) throw error
  const { error: e2 } = await c.auth.mfa.challengeAndVerify({ factorId: data.id, code: totp(data.totp.secret) })
  if (e2) throw e2
  return data.totp.secret
}
async function verify(c, secret) {
  const { data } = await c.auth.mfa.listFactors()
  const f = data.totp.find((x) => x.status === 'verified')
  const { error } = await c.auth.mfa.challengeAndVerify({ factorId: f.id, code: totp(secret) })
  if (error) throw error
}
async function rest(c, path, init = {}) {
  const { data } = await c.auth.getSession()
  const r = await fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { apikey: KEY, Authorization: `Bearer ${data.session?.access_token ?? KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation', ...(init.headers ?? {}) } })
  const text = await r.text()
  let body; try { body = JSON.parse(text) } catch { body = text }
  return { status: r.status, body }
}
const ids = {}

if (phase === '1') {
  const user = await login('user')
  const admin = await login('admin')
  const owner = await login('owner')
  for (const [k, c] of Object.entries({ user, admin, owner })) ids[k] = (await c.auth.getUser()).data.user.id
  const aiStatus = async (c) => (await c.functions.invoke('ai', { body: { action: 'status' } })).data

  console.log('Acceso')
  let r = await call(user, 'hello')
  ok(r.status === 403 && r.error === 'forbidden', 'usuario común: 403 sin acceso', JSON.stringify(r))
  r = await call(user, 'query', 'overview')
  ok(r.status === 403, 'usuario común: no puede leer el resumen')
  r = await call(user, 'exec', 'grant_plan', { user_id: ids.user, tier: 'full', days: 30 })
  ok(r.status === 403, 'usuario común: no puede darse un plan')
  r = await fetch(FN, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: '{"op":"hello"}' })
  ok(r.status === 401, 'sin token: 401')
  r = await call(admin, 'hello', '', {}, { Origin: 'https://evil.example' })
  ok(r.status === 403, 'origen no permitido: 403')
  r = await call(admin, 'hello')
  ok(r.status === 401 && r.error === 'mfa_required' && r.enrolled === false, 'admin sin 2FA: pide activarla', JSON.stringify(r))
  r = await call(admin, 'query', 'overview')
  ok(r.status === 401 && r.error === 'mfa_required', 'admin sin 2FA: no lee nada')

  console.log('2FA admin')
  const adminSecret = await enroll(admin)
  r = await call(admin, 'hello')
  ok(r.status === 200 && r.gate?.role === 'admin', 'admin con 2FA: entra', JSON.stringify(r))

  console.log('Permisos del admin')
  r = await call(admin, 'exec', 'set_role', { user_id: ids.user, role: 'beta' })
  ok(r.status === 403, 'admin: no cambia roles')
  r = await call(admin, 'exec', 'set_price', { id: 'full_month', amount_cents: 100 })
  ok(r.status === 403, 'admin: no cambia precios')
  r = await call(admin, 'exec', 'refund', { user_id: ids.user })
  ok(r.status === 403, 'admin: no hace reembolsos')
  r = await call(admin, 'exec', 'save_releases', { rows: [] })
  ok(r.status === 400, 'admin: acción interna no expuesta')
  r = await call(admin, 'exec', 'grant_plan', { user_id: ids.user, tier: 'full', days: 120 })
  ok(r.status === 403, 'admin: no puede dar más de 90 días')
  r = await call(admin, 'exec', 'grant_plan', { user_id: ids.owner, tier: 'full', days: 10 })
  ok(r.status === 403, 'admin: no da planes al owner')
  r = await call(admin, 'exec', 'grant_plan', { user_id: ids.admin, tier: 'full', days: 10 })
  ok(r.status === 403, 'admin: no se da un plan a sí mismo')
  r = await call(admin, 'exec', 'ban_user', { user_id: ids.owner })
  ok(r.status === 403, 'admin: no banea al owner')
  r = await call(admin, 'exec', 'set_rank_limits', { scope: 'admin', template: 9999 })
  ok(r.status === 403, 'admin: no cambia cuotas de admins')
  r = await call(admin, 'exec', 'set_user_limits', { user_id: ids.owner, template: 1 })
  ok(r.status === 403, 'admin: no cambia cuotas del owner')

  console.log('Acciones del admin')
  r = await call(admin, 'exec', 'grant_plan', { user_id: ids.user, tier: 'full', days: 30, reason: 'prueba' })
  ok(r.status === 200 && r.grant_id, 'admin: regala Full 30 días')
  let st = await aiStatus(user)
  ok(st?.tier === 'full' && st?.source === 'grant' && st?.pro === true, 'el usuario ve Full regalado (función ai)', JSON.stringify(st))
  ok(st?.limits?.template === 100 && st?.limits?.chat === 1000, 'cuotas de Full: 100 plantillas / 1000 mensajes', JSON.stringify(st?.limits))
  r = await call(admin, 'exec', 'revoke_grant', { grant_id: r.grant_id })
  ok(r.status === 200, 'admin: quita el plan')
  st = await aiStatus(user)
  ok(st?.tier === null && st?.pro === false, 'el usuario vuelve a no tener plan')
  r = await call(admin, 'exec', 'grant_plan', { user_id: ids.user, tier: 'basic', days: 7 })
  st = await aiStatus(user)
  ok(st?.tier === 'basic' && st?.limits?.template === 25 && st?.limits?.chat === 300 && st?.limits?.roto === 25, 'Básico: 25 / 300 / roto 25', JSON.stringify(st?.limits))
  r = await call(admin, 'exec', 'set_user_limits', { user_id: ids.user, template: 5, note: 'prueba' })
  st = await aiStatus(user)
  ok(r.status === 200 && st?.limits?.template === 5 && st?.limits?.chat === 300, 'ajuste por usuario: 5 plantillas')
  r = await call(admin, 'exec', 'set_user_limits', { user_id: ids.user, clear: true })
  st = await aiStatus(user)
  ok(r.status === 200 && st?.limits?.template === 25, 'quitar ajuste: vuelve a 25')
  r = await user.functions.invoke('ai', { body: { action: 'use', kind: 'roto' } })
  ok(r.data?.ok === true && r.data?.used?.roto === 1, 'roto IA: cuenta un uso (función ai)', JSON.stringify(r.data ?? r.error))
  r = await call(admin, 'exec', 'set_rank_limits', { scope: 'basic', template: 26, chat: 300, roto: 25 })
  st = await aiStatus(user)
  ok(r.status === 200 && st?.limits?.template === 26, 'admin: cambia cuota de Básico')
  await call(admin, 'exec', 'set_rank_limits', { scope: 'basic', template: 25, chat: 300, roto: 25 })
  r = await call(admin, 'exec', 'discount_save', { name: 'Prueba', code: 'PRUEBA-PANEL', percent: 20, starts_at: new Date().toISOString(), ends_at: new Date(Date.now() + 864e5).toISOString() })
  ok(r.status === 200 && r.id, 'admin: crea descuento')
  const discountId = r.id
  r = await call(admin, 'exec', 'discount_end', { id: discountId })
  ok(r.status === 200, 'admin: termina descuento')
  r = await call(admin, 'exec', 'bug_update', { id: 999999999, status: 'fixed' })
  ok(r.status === 404, 'bug inexistente: 404')
  r = await call(admin, 'exec', 'nope')
  ok(r.status === 400, 'acción desconocida: 400')
  for (const q of ['overview', 'users', 'subscriptions', 'staff', 'bugs', 'limits', 'prices', 'audit', 'releases']) {
    r = await call(admin, 'query', q)
    ok(r.status === 200 && !r.error, `admin: lee ${q}`, JSON.stringify(r).slice(0, 200))
  }
  r = await call(admin, 'query', 'user', { user_id: ids.user })
  ok(r.status === 200 && r.user?.email === users.user.email, 'admin: ve el detalle de un usuario')
  r = await call(admin, 'query', 'releases', { refresh: true })
  ok(r.status === 200 && Array.isArray(r.rows), 'admin: actualiza descargas desde GitHub', JSON.stringify(r).slice(0, 200))

  console.log('Ban')
  r = await call(admin, 'exec', 'ban_user', { user_id: ids.user, hours: 24, reason: 'prueba' })
  ok(r.status === 200, 'admin: banea a un usuario sin rol')
  const { error: banErr } = await client().auth.signInWithPassword({ email: users.user.email, password: users.user.password })
  ok(!!banErr && /banned/i.test(banErr.message), 'baneado: no puede entrar', banErr?.message)
  const { error: refErr } = await user.auth.refreshSession()
  ok(!!refErr, 'baneado: su sesión abierta ya no se renueva')
  r = await user.functions.invoke('ai', { body: { action: 'run', kind: 'chat', messages: [{ role: 'user', content: 'hola' }] } })
  ok(!!r.error, 'baneado: la IA no le responde')
  r = await call(admin, 'exec', 'unban_user', { user_id: ids.user })
  ok(r.status === 200, 'admin: desbanea')
  const user2 = await login('user').catch(() => null)
  ok(!!user2, 'desbaneado: vuelve a entrar')

  console.log('Owner')
  r = await call(owner, 'hello')
  ok(r.status === 401 && r.error === 'mfa_required', 'owner sin 2FA: tampoco entra')
  const ownerSecret = await enroll(owner)
  r = await call(owner, 'hello')
  ok(r.status === 200 && r.gate?.role === 'owner', 'owner con 2FA: entra')
  r = await call(owner, 'exec', 'set_role', { user_id: ids.owner, role: 'admin' })
  ok(r.status === 403, 'owner: no cambia su propio rol')
  r = await call(owner, 'exec', 'set_role', { user_id: ids.user, role: 'owner' })
  ok(r.status === 403, 'owner: no puede crear otro owner desde el panel')
  r = await call(owner, 'exec', 'set_role', { user_id: ids.user, role: 'beta', expires_at: new Date(Date.now() + 864e5).toISOString() })
  st = await aiStatus(user2)
  ok(r.status === 200 && st?.role === 'beta' && st?.roleExpiresAt, 'owner: da Beta con vencimiento', JSON.stringify(st))
  r = await call(owner, 'exec', 'set_role', { user_id: ids.user, role: '' })
  st = await aiStatus(user2)
  ok(r.status === 200 && st?.role === null, 'owner: quita el rol')
  r = await call(owner, 'exec', 'set_price', { id: 'full_month', amount_cents: 2600 })
  ok(r.status === 200, 'owner: cambia un precio')
  r = await call(owner, 'exec', 'set_price', { id: 'full_month', amount_cents: 2500 })
  r = await call(owner, 'query', 'prices')
  ok(r.prices?.find((p) => p.id === 'full_month')?.amount_cents === 2500, 'precio vuelve a US$ 25')
  r = await call(owner, 'exec', 'refund', { user_id: ids.user })
  ok(r.status === 400 && r.error === 'paddle_not_connected', 'owner: reembolso espera a Paddle')

  console.log('Directo a la base (sin pasar por el panel)')
  for (const t of ['admin_audit_log', 'admin_sessions', 'plan_grants', 'ai_limits', 'ai_limit_overrides', 'discount_events', 'release_stats']) {
    r = await rest(admin, `${t}?select=*&limit=1`)
    ok(r.status >= 400, `admin con 2FA no lee ${t} directo (${r.status})`)
  }
  r = await rest(user2, 'prices?select=id,amount_cents')
  ok(r.status === 200 && r.body.length === 4, 'precios: públicos (lectura)')
  r = await rest(user2, 'prices?id=eq.full_month', { method: 'PATCH', body: JSON.stringify({ amount_cents: 100 }) })
  ok(r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0), 'precios: nadie los cambia directo')
  for (const fn of ['admin_exec', 'admin_query', 'admin_gate', 'admin_log', 'account_status', 'admin_effective_role']) {
    r = await rest(owner, `rpc/${fn}`, { method: 'POST', body: JSON.stringify({}) })
    ok(r.status >= 400, `owner no llama ${fn} directo (${r.status})`)
  }
  r = await rest(admin, 'admin_audit_log?id=gt.0', { method: 'DELETE' })
  ok(r.status >= 400, 'auditoría: no se borra por API')
  r = await rest(user2, `profiles?id=eq.${ids.user}`, { method: 'PATCH', body: JSON.stringify({ role: 'admin' }) })
  ok(r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0), 'usuario: no se da rol')
  r = await rest(admin, `profiles?id=eq.${ids.admin}`, { method: 'PATCH', body: JSON.stringify({ role: 'owner' }) })
  ok(r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0), 'admin: no se sube a owner')
  r = await rest(admin, 'bug_reports?id=gt.0', { method: 'PATCH', body: JSON.stringify({ status: 'fixed' }) })
  ok(r.status >= 400 || (Array.isArray(r.body) && r.body.length === 0), 'bugs: solo se cambian desde el panel (con auditoría)')
  r = await rest(admin, `plan_grants`, { method: 'POST', body: JSON.stringify({ user_id: ids.admin, tier: 'full', ends_at: new Date(Date.now() + 864e5).toISOString() }) })
  ok(r.status >= 400, 'admin: no se regala un plan directo')

  console.log('Auditoría')
  r = await call(owner, 'query', 'audit', { limit: 200 })
  const acts = new Set(r.rows?.filter((a) => [ids.admin, ids.owner, ids.user].includes(a.actor_id)).map((a) => `${a.action}:${a.outcome}`))
  for (const a of ['access:denied', 'grant_plan:ok', 'grant_plan:denied', 'revoke_grant:ok', 'ban_user:ok', 'ban_user:denied', 'unban_user:ok', 'set_role:ok', 'set_role:denied', 'set_price:ok', 'set_price:denied', 'session_start:ok', 'view_user:ok', 'discount_save:ok', 'set_user_limits:ok', 'save_releases:ok']) {
    ok(acts.has(a), `registrado: ${a}`)
  }

  console.log('Cerrar sesión')
  r = await call(owner, 'logout')
  ok(r.status === 200, 'owner: logout')
  r = await call(owner, 'hello')
  ok(r.status === 401, 'después del logout el mismo token ya no sirve', JSON.stringify(r))

  // para la fase 2 y 3
  const { data: s } = await admin.auth.getSession()
  writeFileSync(STATE, JSON.stringify({ ids, adminSecret, ownerSecret, adminSession: s.session }, null, 1))
}

if (phase === '2') {
  // la sesión del admin quedó "inactiva" 16 min (por SQL)
  const admin = client()
  await admin.auth.setSession({ access_token: state.adminSession.access_token, refresh_token: state.adminSession.refresh_token })
  let r = await call(admin, 'hello')
  ok(r.status === 401 && r.error === 'session_ended' && r.reason === 'idle', 'inactiva 15 min: el servidor corta la sesión', JSON.stringify(r))
  r = await call(admin, 'hello')
  ok(r.status === 401, 'y no se puede reusar')
  const { error } = await admin.auth.refreshSession()
  ok(!!error, 'el refresh token de esa sesión ya no sirve')
  // sesión nueva con 2FA: entra
  const admin2 = await login('admin')
  await verify(admin2, state.adminSecret)
  r = await call(admin2, 'hello')
  ok(r.status === 200, 'entrando de nuevo con código: ok')
  const { data: s } = await admin2.auth.getSession()
  writeFileSync(STATE, JSON.stringify({ ...state, adminSession2: s.session }, null, 1))
}

if (phase === '3') {
  // el código 2FA de esta sesión (sin sesión de panel todavía) tiene 16 min
  const admin = client()
  await admin.auth.setSession({ access_token: state.adminSession3.access_token, refresh_token: state.adminSession3.refresh_token })
  let r = await call(admin, 'hello')
  ok(r.status === 401 && r.error === 'reauth', 'código 2FA viejo: pide uno nuevo', JSON.stringify(r))
  await verify(admin, state.adminSecret)
  r = await call(admin, 'hello')
  ok(r.status === 200, 'con código nuevo: entra')
}

if (phase === 'prep3') {
  // sesión nueva con 2FA verificado pero sin pedir nada al panel
  const admin = await login('admin')
  await verify(admin, state.adminSecret)
  const { data: s } = await admin.auth.getSession()
  writeFileSync(STATE, JSON.stringify({ ...state, adminSession3: s.session }, null, 1))
  console.log('session', JSON.parse(Buffer.from(s.session.access_token.split('.')[1], 'base64url')).session_id)
}

console.log(`\n${pass} ok, ${fail} fallaron`)
process.exit(fail ? 1 : 0)
