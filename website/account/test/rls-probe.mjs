// Prueba RLS contra la API real con un usuario común: solo lee lo suyo y no puede darse plan ni rol.
//   NODE_USE_ENV_PROXY=1 TEST_EMAIL=… TEST_PASSWORD=… node test/rls-probe.mjs
const URL_ = 'https://wiowdniuhuilukmflvhp.supabase.co'
const KEY = 'sb_publishable_toiSHL6KD3IL0qqkS-mKFA_FoFvFu6m'
let failed = 0
const ok = (c, n, x = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  — ' + x : ''}`); if (!c) failed++ }
const req = async (method, path, { token, body, prefer } = {}) => {
  const r = await fetch(URL_ + path, { method, headers: { apikey: KEY, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(prefer ? { Prefer: prefer } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = t }
  return { status: r.status, body: j }
}
const denied = (r) => r.status === 401 || r.status === 403 || r.body?.code === '42501'
const login = await req('POST', '/auth/v1/token?grant_type=password', { body: { email: process.env.TEST_EMAIL, password: process.env.TEST_PASSWORD } })
const T = login.body.access_token, uid = login.body.user?.id
ok(!!T, 'login del usuario de prueba')

for (const t of ['profiles', 'subscriptions', 'ai_usage', 'bug_reports']) {
  const r = await req('GET', `/rest/v1/${t}?select=*`, { token: T })
  const rows = Array.isArray(r.body) ? r.body : []
  ok(r.status === 200 && rows.every((x) => (x.id ?? x.user_id) === uid || x.user_id === uid), `${t}: solo ve sus filas`, `${rows.length} filas`)
  const a = await req('GET', `/rest/v1/${t}?select=*`)
  ok(denied(a) || (Array.isArray(a.body) && a.body.length === 0), `${t}: sin sesión no ve nada`, `${a.status}`)
}
ok(denied(await req('PATCH', `/rest/v1/subscriptions?user_id=eq.${uid}`, { token: T, body: { status: 'active', current_period_end: '2099-01-01' } })), 'no puede activarse la suscripción')
ok(denied(await req('PATCH', `/rest/v1/profiles?id=eq.${uid}`, { token: T, body: { role: 'owner', is_admin: true } })), 'no puede darse rol owner')
ok(denied(await req('POST', '/rest/v1/subscriptions', { token: T, body: { user_id: uid, status: 'active' } })), 'no puede insertar suscripciones')
ok(denied(await req('DELETE', `/rest/v1/profiles?id=eq.${uid}`, { token: T })), 'no puede borrar su perfil')
ok(denied(await req('POST', '/rest/v1/ai_usage', { token: T, body: { user_id: uid, kind: 'chat' } })), 'no puede tocar su uso de IA')
const upd = await req('PATCH', '/rest/v1/bug_reports?id=gt.0', { token: T, body: { status: 'fixed' }, prefer: 'return=representation' })
ok(denied(upd) || (Array.isArray(upd.body) && upd.body.length === 0), 'no puede editar reportes de otros', `${upd.status} ${JSON.stringify(upd.body).slice(0, 80)}`)
const del = await req('DELETE', '/rest/v1/bug_reports?id=gt.0', { token: T, prefer: 'return=representation' })
ok(denied(del) || (Array.isArray(del.body) && del.body.length === 0), 'no puede borrar reportes', `${del.status}`)
ok(denied(await req('POST', '/rest/v1/bug_reports', { token: T, body: { user_id: uid, description: 'x', status: 'fixed' } })), 'no puede crear reportes ya "resueltos"')
const staff = await req('POST', '/rest/v1/rpc/is_staff', { token: T, body: {} })
ok(staff.body === false, 'is_staff() = false para un usuario común')
// metadata del usuario (la puede editar él mismo) no debe dar rol ni plan
await req('PUT', '/auth/v1/user', { token: T, body: { data: { role: 'owner', is_admin: true, plan: 'pro' } } })
const st = await req('POST', '/functions/v1/ai', { token: T, body: { action: 'status' } })
ok(st.status === 200 && st.body.role === null && st.body.pro === false, 'poner role/plan en su metadata no le da nada', JSON.stringify(st.body))
console.log(failed ? `\n${failed} FALLARON` : '\nRLS OK')
process.exit(failed ? 1 : 0)
