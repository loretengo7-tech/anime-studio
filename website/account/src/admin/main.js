/**
 * AnimeStudio — panel de administración (animestudio.online/admin/), solo owner y admin.
 *
 * La seguridad está en el SERVIDOR: cada pedido va a la Edge Function "admin", que verifica el
 * token, el rol en `profiles` (con vencimiento), la verificación en dos pasos (aal2), que la sesión
 * no esté inactiva hace 15 min, y después las funciones SQL vuelven a chequear el rol, aplican las
 * reglas de cada acción y la anotan en la auditoría. Esta página solo muestra y pide.
 *
 * Acá va únicamente la clave publishable. La sesión se guarda en sessionStorage (se borra al cerrar
 * la pestaña) y aparte de la de /cuenta/.
 */
import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL = 'https://wiowdniuhuilukmflvhp.supabase.co'
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_toiSHL6KD3IL0qqkS-mKFA_FoFvFu6m'
const FN_URL = `${SUPABASE_URL}/functions/v1/admin`
const IDLE_MS = 15 * 60_000
const WARN_MS = 60_000
const PING_MS = 4 * 60_000

const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    storage: window.sessionStorage,
    storageKey: 'animestudio-admin:auth',
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
})

const $ = (sel, root = document) => root.querySelector(sel)

// ------------------------------------------------------------------ helpers de DOM (siempre texto, nunca HTML)
function h(tag, props, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else if (k === 'style') el.style.cssText = v // CSSOM: permitido por la CSP (style-src 'self')
    else if (k === 'dataset') Object.assign(el.dataset, v)
    else if (k === 'value' || k === 'checked' || k === 'selected') el[k] = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue
    el.append(kid instanceof Node ? kid : String(kid))
  }
  return el
}
const fmtDate = (iso) => (iso ? new Intl.DateTimeFormat('es', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(iso)) : '—')
const fmtDateTime = (iso) => (iso ? new Intl.DateTimeFormat('es', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)) : '—')
const fmtNum = (n) => new Intl.NumberFormat('es').format(Number(n) || 0)
const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)} k` : String(n || 0))
const money = (cents) => `US$ ${(Number(cents || 0) / 100).toFixed(Number(cents) % 100 ? 2 : 0)}`
const isFuture = (iso) => iso && new Date(iso) > new Date()
const endOfDay = (v) => (v ? new Date(`${v}T23:59:59`).toISOString() : '')
const toLocalInput = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

const TIER = { basic: 'Básico', full: 'Full' }
const SOURCE = { paddle: 'pago', grant: 'regalado', role: 'por rol' }
const ROLE = { owner: 'Owner', admin: 'Admin', beta: 'Beta' }
const BUG = { new: 'Nuevo', reviewing: 'Revisando', fixed: 'Arreglado', wont_fix: 'No se arregla', duplicate: 'Duplicado' }
const PRICE = { basic_month: 'Básico mensual', basic_year: 'Básico anual', full_month: 'Full mensual', full_year: 'Full anual' }
const ACTION = {
  session_start: 'Entró al panel', session_end: 'Sesión cerrada', access: 'Intento de entrar', view_user: 'Vio un usuario',
  set_role: 'Cambió rol', grant_plan: 'Dio plan', revoke_grant: 'Quitó plan', ban_user: 'Baneó', unban_user: 'Desbaneó',
  set_user_limits: 'Cuotas de un usuario', set_rank_limits: 'Cuotas de un rango', bug_update: 'Actualizó bug',
  set_price: 'Cambió precio', discount_save: 'Guardó descuento', discount_end: 'Terminó descuento',
  save_releases: 'Actualizó descargas', refund: 'Reembolso', cancel_subscription: 'Canceló suscripción',
}
const OUTCOME = { ok: 'OK', denied: 'Denegado', error: 'Error' }

const chip = (text, v) => h('span', { class: 'chip', dataset: v ? { v, role: v } : undefined }, text)
const roleChip = (r) => (r ? chip(ROLE[r] ?? r, r) : h('span', { class: 'muted' }, '—'))
const tierChip = (t, src) => (t ? h('span', null, chip(TIER[t] ?? t, t), src ? h('span', { class: 'muted' }, ` ${SOURCE[src] ?? src}`) : null) : h('span', { class: 'muted' }, 'Sin plan'))

function table(cols, rows, { onRow, empty = 'No hay nada para mostrar.' } = {}) {
  if (!rows.length) return h('div', { class: 'tbl-wrap' }, h('p', { class: 'empty' }, empty))
  return h('div', { class: 'tbl-wrap' }, h('table', null,
    h('thead', null, h('tr', null, cols.map((c) => h('th', { class: c.num ? 'num' : null }, c.label)))),
    h('tbody', null, rows.map((r) => h('tr', {
      class: onRow ? 'click' : null,
      tabindex: onRow ? '0' : null,
      onclick: onRow ? () => onRow(r) : null,
      onkeydown: onRow ? (e) => { if (e.key === 'Enter') onRow(r) } : null,
    }, cols.map((c) => h('td', { class: [c.num ? 'num' : '', c.wrap ? 'wrap' : ''].join(' ').trim() || null }, c.cell(r))))))))
}
const stat = (k, v, d, warn) => h('div', { class: `stat${warn ? ' warn' : ''}` }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v), d ? h('span', { class: 'd' }, d) : null)
const panel = (title, ...kids) => h('div', { class: 'glass panel' }, h('h2', null, title), ...kids)
const head = (title, sub, ...right) => h('div', { class: 'sec-head' }, h('div', null, h('h1', null, title), sub ? h('p', { class: 'sub' }, sub) : null), right.length ? h('div', { class: 'btns' }, right) : null)
const lock = (text = 'Solo el owner') => h('p', { class: 'lock' }, `🔒 ${text}`)
const field = (label, input) => h('label', null, label, input)
const select = (name, options, value) => h('select', { name }, Object.entries(options).map(([v, t]) => h('option', { value: v, selected: v === (value ?? '') }, t)))

// ------------------------------------------------------------------ vistas
const VIEWS = ['loading', 'login', 'enroll', 'mfa', 'denied', 'app']
function show(name) {
  document.body.dataset.view = name
  for (const v of VIEWS) $(`#v-${v}`).hidden = v !== name
  $('#who').hidden = name !== 'app'
}
function say(el, text, kind = 'err') {
  el.textContent = text
  el.dataset.kind = kind
  el.hidden = !text
}
let flashTimer
function flash(text, kind = 'ok') {
  const el = $('#app-msg')
  say(el, text, kind)
  clearTimeout(flashTimer)
  flashTimer = setTimeout(() => { el.hidden = true }, kind === 'ok' ? 5000 : 9000)
  el.scrollIntoView({ block: 'nearest' })
}
async function busy(btn, fn) {
  if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true') }
  try { return await fn() } finally { if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy') } }
}

function translate(error) {
  const code = String(error?.code || '')
  const m = String(error?.message || error || '')
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(m)) return 'Email o contraseña incorrectos.'
  if (code === 'user_banned' || /banned/i.test(m)) return 'Esta cuenta está suspendida.'
  if (code === 'email_not_confirmed') return 'Primero confirmá tu email.'
  if (code === 'mfa_verification_failed' || /invalid totp|code.*invalid|invalid.*code/i.test(m)) return 'Código incorrecto o vencido. Probá con el que muestra ahora la app.'
  if (/rate limit|too many/i.test(m) || code === 'over_request_rate_limit') return 'Demasiados intentos. Esperá un minuto.'
  if (/ip address/i.test(m)) return 'Tu conexión cambió mientras verificábamos. Probá de nuevo.'
  if (/fetch|network/i.test(m)) return 'Sin conexión con el servidor.'
  return m || 'Algo salió mal.'
}

// ------------------------------------------------------------------ API (Edge Function "admin")
class GateError extends Error {
  constructor(j) { super(j.message || j.error); this.gate = j }
}
let me = { role: null, email: '', id: '' }
let lastServer = 0

async function apiRaw(op, name, args) {
  const { data } = await sb.auth.getSession()
  const token = data.session?.access_token
  if (!token) return { error: 'not_signed_in' }
  let r
  try {
    r = await fetch(FN_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, name, args }),
    })
  } catch { return { error: 'network', message: 'Sin conexión con el servidor.' } }
  lastServer = Date.now()
  return r.json().catch(() => ({ error: 'bad_response', message: `Error del servidor (${r.status}).` }))
}

const GATE = new Set(['not_signed_in', 'mfa_required', 'reauth', 'session_ended', 'session'])
async function api(op, name, args = {}) {
  const j = await apiRaw(op, name, args)
  // errores de la puerta (rol, 2FA, sesión): cambian de pantalla
  if (GATE.has(j.error) || (j.error === 'forbidden' && !j.gate)) {
    await onGate(j)
    throw new GateError(j)
  }
  if (j.gate?.role) me.role = j.gate.role
  if (j.error) throw new Error(j.message || 'No se pudo completar.')
  return j
}

async function onGate(j) {
  if (j.error === 'forbidden') return showDenied()
  if (j.error === 'mfa_required') return j.enrolled ? showMfa() : showEnroll()
  if (j.error === 'reauth') return showMfa('Por seguridad, cada vez que entrás al panel hace falta un código nuevo.')
  await leave(j.message || 'Entrá de nuevo.')
}

// ------------------------------------------------------------------ entrar
async function enter() {
  try {
    const j = await api('hello')
    const { data } = await sb.auth.getSession()
    me = { role: j.gate.role, email: j.gate.email || '', id: data.session?.user.id ?? '' }
    startApp()
  } catch (e) {
    if (!(e instanceof GateError)) showLogin(e.message)
  }
}

function showLogin(text = '') {
  stopApp()
  show('login')
  say($('#login-msg'), text, 'err')
  $('#f-login [name=email]').focus()
}

$('#f-login').addEventListener('submit', async (e) => {
  e.preventDefault()
  const f = e.currentTarget
  const btn = f.querySelector('button[type=submit]')
  const email = f.email.value.trim()
  const password = f.password.value
  if (!email || !password) return say($('#login-msg'), 'Completá email y contraseña.')
  await busy(btn, async () => {
    const { error } = await sb.auth.signInWithPassword({ email, password })
    if (error) return say($('#login-msg'), translate(error))
    f.password.value = ''
    say($('#login-msg'), '')
    await enter()
  })
})

/** Pide el desafío y verifica el código. Si la conexión cambió de IP entre los dos pasos, reintenta. */
async function verifyCode(factorId, code) {
  let last = null
  for (let i = 0; i < 3; i++) {
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId, code })
    if (!error) return null
    last = error
    if (!/ip address/i.test(error.message)) break
  }
  return last
}

let enrollFactor = null
async function showEnroll() {
  stopApp()
  show('enroll')
  const msg = $('#enroll-msg')
  say(msg, '')
  $('#enroll-qr').removeAttribute('src')
  $('#enroll-secret').textContent = '…'
  // borrar intentos anteriores sin terminar y crear uno nuevo
  const { data: list } = await sb.auth.mfa.listFactors()
  for (const f of list?.all ?? []) {
    if (f.factor_type === 'totp' && f.status !== 'verified') await sb.auth.mfa.unenroll({ factorId: f.id })
  }
  const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: `AnimeStudio ${new Date().toISOString().slice(0, 10)} ${Math.random().toString(36).slice(2, 6)}` })
  if (error) return say(msg, translate(error))
  enrollFactor = data.id
  if (/^data:image\/svg\+xml[;,]/.test(data.totp.qr_code)) $('#enroll-qr').src = data.totp.qr_code
  $('#enroll-secret').textContent = data.totp.secret
  $('#f-enroll [name=code]').value = ''
  $('#f-enroll [name=code]').focus()
}

$('#f-enroll').addEventListener('submit', async (e) => {
  e.preventDefault()
  const f = e.currentTarget
  const code = f.code.value.replace(/\D/g, '')
  if (code.length !== 6) return say($('#enroll-msg'), 'El código tiene 6 dígitos.')
  await busy(f.querySelector('button[type=submit]'), async () => {
    const error = await verifyCode(enrollFactor, code)
    if (error) return say($('#enroll-msg'), translate(error))
    await enter()
  })
})

function showMfa(lead) {
  stopApp()
  show('mfa')
  $('#mfa-lead').textContent = lead || 'Abrí tu app de autenticación y escribí el código de 6 dígitos de AnimeStudio.'
  say($('#mfa-msg'), '')
  $('#f-mfa [name=code]').value = ''
  $('#f-mfa [name=code]').focus()
}

$('#f-mfa').addEventListener('submit', async (e) => {
  e.preventDefault()
  const f = e.currentTarget
  const code = f.code.value.replace(/\D/g, '')
  if (code.length !== 6) return say($('#mfa-msg'), 'El código tiene 6 dígitos.')
  await busy(f.querySelector('button[type=submit]'), async () => {
    const { data } = await sb.auth.mfa.listFactors()
    const factor = (data?.totp ?? []).find((x) => x.status === 'verified')
    if (!factor) return showEnroll()
    const error = await verifyCode(factor.id, code)
    if (error) return say($('#mfa-msg'), translate(error))
    await enter()
  })
})

function showDenied() {
  stopApp()
  show('denied')
}

/** Cierra la sesión del panel en el servidor (y la de login) y vuelve al inicio. */
async function leave(text = '') {
  stopApp()
  await apiRaw('logout').catch(() => {})
  await sb.auth.signOut({ scope: 'local' }).catch(() => {})
  showLogin(text)
}
document.querySelectorAll('[data-signout]').forEach((b) => b.addEventListener('click', () => leave('')))
$('#btn-logout').addEventListener('click', () => leave('Cerraste la sesión.'))

// ------------------------------------------------------------------ inactividad (15 min)
// El servidor también la controla: si pasan 15 min sin pedidos, la sesión ya no sirve.
let appActive = false
let lastActivity = Date.now()
function activity() {
  lastActivity = Date.now()
  if (!$('#idle').hidden) $('#idle').hidden = true
}
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove', 'scroll']) addEventListener(ev, activity, { passive: true, capture: true })
$('#idle-stay').addEventListener('click', activity)
setInterval(tick, 1000)
document.addEventListener('visibilitychange', tick)
function tick() {
  if (!appActive) return
  const idle = Date.now() - lastActivity
  if (idle >= IDLE_MS) {
    appActive = false
    leave('Se cerró la sesión por inactividad (15 min).')
    return
  }
  if (idle >= IDLE_MS - WARN_MS) {
    $('#idle').hidden = false
    $('#idle-left').textContent = String(Math.ceil((IDLE_MS - idle) / 1000))
  }
  // si la persona está activa pero no pidió nada, avisar al servidor para que no corte la sesión
  if (Date.now() - lastServer > PING_MS && idle < PING_MS) {
    lastServer = Date.now()
    api('hello').catch(() => {})
  }
}

function startApp() {
  appActive = true
  lastActivity = Date.now()
  show('app')
  $('#who-email').textContent = me.email
  const rc = $('#who-role')
  rc.textContent = ROLE[me.role] ?? me.role
  rc.dataset.role = me.role
  document.querySelectorAll('[data-owner]').forEach((a) => { a.hidden = me.role !== 'owner' })
  route()
}
function stopApp() {
  appActive = false
  $('#idle').hidden = true
}

// ------------------------------------------------------------------ secciones
const SECTIONS = {
  resumen: renderResumen, usuarios: renderUsuarios, roles: renderRoles, suscripciones: renderSuscripciones,
  precios: renderPrecios, bugs: renderBugs, cuotas: renderCuotas, versiones: renderVersiones, actividad: renderActividad,
}
let routeToken = 0
function route() {
  if (!appActive) return
  let [sec, param] = location.hash.replace(/^#/, '').split('/')
  if (!SECTIONS[sec] || (sec === 'roles' && me.role !== 'owner')) {
    sec = 'resumen'
    param = ''
    history.replaceState(null, '', '#resumen')
  }
  document.querySelectorAll('.side a').forEach((a) => {
    if (a.dataset.sec === sec) a.setAttribute('aria-current', 'page')
    else a.removeAttribute('aria-current')
  })
  const box = $('#sec')
  const token = ++routeToken
  const where = `${sec}/${param ?? ''}`
  // otra pantalla: "cargando"; la misma (después de una acción): se reemplaza al llegar
  if (!box.firstChild || box.dataset.where !== where) {
    box.replaceChildren(h('p', { class: 'loading' }, 'Cargando', h('i')))
    delete box.dataset.ready
  }
  box.dataset.sec = sec
  box.dataset.where = where
  SECTIONS[sec](param ? decodeURIComponent(param) : '')
    .then((nodes) => {
      if (token !== routeToken) return
      box.replaceChildren(...[nodes].flat())
      box.dataset.ready = where
    })
    .catch((e) => { if (!(e instanceof GateError) && token === routeToken) box.replaceChildren(h('p', { class: 'msg' }, e.message)) })
}
addEventListener('hashchange', route)
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash }

/** Ejecuta una acción en el servidor y refresca la sección. */
async function act(btn, name, args, okText) {
  return busy(btn, async () => {
    try {
      const j = await api('exec', name, args)
      flash(okText, 'ok')
      route()
      return j
    } catch (e) {
      if (!(e instanceof GateError)) flash(e.message, 'err')
      return null
    }
  })
}

/** Busca un usuario por email exacto (para los formularios que piden email). */
async function findUser(email) {
  const q = email.trim().toLowerCase()
  if (!q) throw new Error('Poné un email.')
  const j = await api('query', 'users', { q, limit: 10 })
  const u = j.rows.find((r) => (r.email || '').toLowerCase() === q)
  if (!u) throw new Error('No hay ninguna cuenta con ese email.')
  return u
}

// ---------------------------------------------------------- resumen
async function renderResumen() {
  const o = await api('query', 'overview')
  const ai = o.ai
  const paid = o.paid
  const max = Math.max(1, ...o.signups.map((d) => d.n))
  return [
    head('Resumen', `Este mes desde el ${fmtDate(o.month_start)}`),
    o.paddle ? null : h('p', { class: 'banner' }, 'Paddle todavía no está conectado: suscripciones pagas e ingresos van a aparecer cuando lo conectemos. Mientras tanto podés dar planes gratis por tiempo.'),
    h('div', { class: 'stats' },
      stat('Usuarios', fmtNum(o.users.total), `+${o.users.last7} en 7 días · +${o.users.last30} en 30 días${o.users.banned ? ` · ${o.users.banned} baneados` : ''}`),
      stat('Suscripciones pagas', fmtNum(paid.total), `Básico ${paid.basic_month + paid.basic_year} · Full ${paid.full_month + paid.full_year}${paid.past_due ? ` · ${paid.past_due} con pago atrasado` : ''}`),
      stat('Planes regalados', fmtNum(o.grants.basic + o.grants.full), `Básico ${o.grants.basic} · Full ${o.grants.full}`),
      stat('Ingresos por mes', money(o.mrr_cents), o.paddle ? 'Estimado de suscripciones activas' : 'Sin pagos hasta conectar Paddle'),
      stat('Descargas', fmtNum(o.downloads.total), o.downloads.day ? `Total al ${fmtDate(o.downloads.day)}` : 'Actualizalas en Versiones'),
      stat('Uso de IA (mes)', fmtNum(ai.template + ai.chat + ai.roto), `${ai.template} plantillas · ${ai.chat} mensajes · ${ai.roto} roto · ${ai.users} usuarios`),
      stat('Tokens de IA (mes)', fmtTokens(ai.input_tokens + ai.output_tokens), `${fmtTokens(ai.input_tokens)} entrada · ${fmtTokens(ai.output_tokens)} salida`),
      stat('Bugs nuevos', fmtNum(o.bugs?.new ?? 0), `${o.bugs?.reviewing ?? 0} en revisión`, (o.bugs?.new ?? 0) > 0),
      stat('Staff sin 2FA', fmtNum(o.staff.staff_without_2fa), `Owner ${o.staff.owner} · Admin ${o.staff.admin} · Beta ${o.staff.beta}`, o.staff.staff_without_2fa > 0),
    ),
    h('div', { class: 'cols' },
      panel('Registros · últimos 30 días',
        h('div', { class: 'bars', role: 'img', 'aria-label': 'Registros por día' }, o.signups.map((d) => h('i', { style: `height:${Math.max(2, (d.n / max) * 100)}%`, title: `${fmtDate(d.day)}: ${d.n}` }))),
        h('p', { class: 'note' }, `${o.signups.reduce((a, d) => a + d.n, 0)} cuentas nuevas en 30 días`)),
      panel('Más uso de IA este mes',
        table([
          { label: 'Usuario', cell: (r) => r.email },
          { label: 'Pedidos', num: true, cell: (r) => fmtNum(r.n) },
        ], o.ai_top, { onRow: (r) => go(`#usuarios/${r.user_id}`), empty: 'Nadie usó la IA este mes.' })),
    ),
  ]
}

// ---------------------------------------------------------- usuarios
const usersState = { q: '', filter: 'all', offset: 0 }
async function renderUsuarios(id) {
  if (id) return renderUser(id)
  const j = await api('query', 'users', { q: usersState.q, filter: usersState.filter, limit: 50, offset: usersState.offset })
  const form = h('form', { class: 'form toolbar', onsubmit: (e) => {
    e.preventDefault()
    usersState.q = e.currentTarget.q.value
    usersState.filter = e.currentTarget.filter.value
    usersState.offset = 0
    route()
  } },
  h('label', { class: 'grow' }, 'Buscar', h('input', { name: 'q', type: 'search', value: usersState.q, placeholder: 'email, nombre o ID' })),
  field('Mostrar', select('filter', { all: 'Todos', staff: 'Con rol', plan: 'Con plan', banned: 'Baneados' }, usersState.filter)),
  h('button', { class: 'btn sm', type: 'submit' }, 'Buscar'))
  const pager = h('div', { class: 'btns' },
    usersState.offset > 0 ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { usersState.offset = Math.max(0, usersState.offset - 50); route() } }, '← Anteriores') : null,
    j.rows.length === 50 ? h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { usersState.offset += 50; route() } }, 'Siguientes →') : null)
  return [
    head('Usuarios', 'Tocá un usuario para ver el detalle, darle un plan, banearlo o cambiar sus cuotas.'),
    form,
    table([
      { label: 'Usuario', cell: (r) => h('div', null, r.email, r.display_name ? h('div', { class: 'muted' }, r.display_name) : null) },
      { label: 'Rol', cell: (r) => h('span', null, roleChip(r.role), r.role && r.role_expires_at ? h('div', { class: 'muted' }, `hasta ${fmtDate(r.role_expires_at)}`) : null) },
      { label: 'Plan', cell: (r) => tierChip(r.tier, r.source) },
      { label: 'Alta', cell: (r) => fmtDate(r.created_at) },
      { label: 'Último acceso', cell: (r) => fmtDateTime(r.last_sign_in_at) },
      { label: 'Estado', cell: (r) => h('span', null, isFuture(r.banned_until) ? chip('Baneado', 'banned') : null, r.mfa ? chip('2FA', 'ok') : null, r.confirmed ? null : h('span', { class: 'muted' }, ' sin confirmar')) },
    ], j.rows, { onRow: (r) => go(`#usuarios/${r.id}`), empty: 'No hay usuarios con ese filtro.' }),
    pager,
  ]
}

async function renderUser(id) {
  const d = await api('query', 'user', { user_id: id })
  const u = d.user
  const acc = d.account
  const targetRole = acc.role
  const self = u.id === me.id
  const adminBlocked = me.role === 'admin' && (targetRole === 'owner' || targetRole === 'admin')
  const banned = isFuture(u.banned_until)
  const canTouch = !self && !adminBlocked && targetRole !== 'owner'

  // plan
  const activeGrants = d.grants.filter((g) => !g.revoked_at && isFuture(g.ends_at))
  const planPanel = panel('Plan',
    h('dl', { class: 'kv' },
      h('div', null, h('dt', null, 'Plan'), h('dd', null, tierChip(acc.tier, acc.source))),
      acc.grantEnd ? h('div', null, h('dt', null, 'Regalo hasta'), h('dd', null, fmtDateTime(acc.grantEnd))) : null,
      h('div', null, h('dt', null, 'Suscripción paga'), h('dd', null, acc.status === 'none' ? 'No (Paddle sin conectar)' : `${acc.status}${acc.periodEnd ? ` · hasta ${fmtDate(acc.periodEnd)}` : ''}`))),
    activeGrants.length ? table([
      { label: 'Regalado', cell: (g) => chip(TIER[g.tier], g.tier) },
      { label: 'Hasta', cell: (g) => fmtDate(g.ends_at) },
      { label: 'Motivo', wrap: true, cell: (g) => g.reason || '—' },
      { label: '', cell: (g) => (self || adminBlocked) ? '' : h('button', { class: 'btn ghost sm', type: 'button', onclick: (e) => {
        e.stopPropagation()
        if (confirm(`¿Quitar el plan ${TIER[g.tier]} regalado a ${u.email}?`)) act(e.currentTarget, 'revoke_grant', { grant_id: g.id }, 'Plan quitado.')
      } }, 'Quitar') },
    ], activeGrants) : null,
    (self || adminBlocked) ? lock(self ? 'No podés darte un plan a vos mismo' : 'Un admin no puede dar planes a owner ni admins') :
      h('form', { class: 'form row', onsubmit: (e) => {
        e.preventDefault()
        const f = e.currentTarget
        act(f.querySelector('button'), 'grant_plan', { user_id: u.id, tier: f.tier.value, days: Number(f.days.value), reason: f.reason.value }, 'Plan regalado.')
      } },
      field('Dar plan', select('tier', { full: 'Full', basic: 'Básico' }, 'full')),
      field(me.role === 'owner' ? 'Días' : 'Días (máx. 90)', h('input', { name: 'days', type: 'number', min: '1', max: me.role === 'owner' ? '3650' : '90', value: '30', required: true })),
      field('Motivo', h('input', { name: 'reason', maxlength: '300', placeholder: 'sorteo, prensa, soporte…' })),
      h('button', { class: 'btn sm', type: 'submit' }, 'Dar plan')))

  // rol
  const rolePanel = panel('Rol',
    h('dl', { class: 'kv' },
      h('div', null, h('dt', null, 'Rol'), h('dd', null, roleChip(targetRole))),
      d.profile?.role_expires_at ? h('div', null, h('dt', null, 'Vence'), h('dd', null, fmtDateTime(d.profile.role_expires_at))) : null),
    me.role !== 'owner' ? lock('Solo el owner cambia roles') :
      self ? lock('Nadie puede cambiar su propio rol') :
        targetRole === 'owner' ? lock('El rol owner solo se cambia por SQL') :
          h('form', { class: 'form row', onsubmit: (e) => {
            e.preventDefault()
            const f = e.currentTarget
            const role = f.role.value
            if (!confirm(`¿Cambiar el rol de ${u.email} a ${role ? ROLE[role] : 'sin rol'}?`)) return
            act(f.querySelector('button'), 'set_role', { user_id: u.id, role, expires_at: endOfDay(f.expires.value) }, 'Rol actualizado.')
          } },
          field('Rol', select('role', { '': 'Sin rol', beta: 'Beta', admin: 'Admin' }, d.profile?.role ?? '')),
          field('Vence (opcional)', h('input', { name: 'expires', type: 'date', value: d.profile?.role_expires_at ? d.profile.role_expires_at.slice(0, 10) : '' })),
          h('button', { class: 'btn sm', type: 'submit' }, 'Guardar rol')))

  // cuotas de IA
  const lim = acc.limits
  const ovr = d.limits_override
  const usedTxt = (k) => `${acc.used[k] ?? 0} / ${lim == null || lim[k] == null ? '∞' : lim[k]}`
  const quotaPanel = panel('IA este mes',
    h('dl', { class: 'kv' },
      h('div', null, h('dt', null, 'Plantillas'), h('dd', { class: 'mono' }, usedTxt('template'))),
      h('div', null, h('dt', null, 'Mensajes'), h('dd', { class: 'mono' }, usedTxt('chat'))),
      h('div', null, h('dt', null, 'Roto IA'), h('dd', { class: 'mono' }, usedTxt('roto')))),
    targetRole === 'owner' ? h('p', { class: 'note' }, 'El owner no tiene límites.') :
      (self || adminBlocked) ? lock(self ? 'No podés cambiar tus propias cuotas' : 'Un admin no cambia cuotas de owner ni admins') :
        h('form', { class: 'form row', onsubmit: (e) => {
          e.preventDefault()
          const f = e.currentTarget
          act(f.querySelector('button[type=submit]'), 'set_user_limits', { user_id: u.id, template: f.template.value, chat: f.chat.value, roto: f.roto.value, expires_at: endOfDay(f.expires.value), note: f.note.value }, 'Cuotas guardadas.')
        } },
        field('Plantillas', h('input', { name: 'template', type: 'number', min: '0', value: ovr?.template ?? '', placeholder: 'del plan' })),
        field('Mensajes', h('input', { name: 'chat', type: 'number', min: '0', value: ovr?.chat ?? '', placeholder: 'del plan' })),
        field('Roto IA', h('input', { name: 'roto', type: 'number', min: '0', value: ovr?.roto ?? '', placeholder: 'del plan' })),
        field('Vence', h('input', { name: 'expires', type: 'date', value: ovr?.expires_at ? ovr.expires_at.slice(0, 10) : '' })),
        field('Nota', h('input', { name: 'note', maxlength: '300', value: ovr?.note ?? '' })),
        h('div', { class: 'btns' },
          h('button', { class: 'btn sm', type: 'submit' }, 'Guardar cuotas'),
          ovr ? h('button', { class: 'btn ghost sm', type: 'button', onclick: (e) => act(e.currentTarget, 'set_user_limits', { user_id: u.id, clear: true }, 'Volvió a las cuotas de su plan.') }, 'Quitar ajuste') : null)),
    h('p', { class: 'note' }, 'Vacío = usa el límite de su plan o rango.'))

  // ban
  const banPanel = panel(banned ? 'Cuenta baneada' : 'Banear',
    banned ? h('p', { class: 'note warn' }, `Baneado hasta ${fmtDateTime(u.banned_until)}.`) : null,
    self ? lock('No podés banearte') : targetRole === 'owner' ? lock('Al owner no se lo puede banear') :
      (me.role === 'admin' && targetRole) ? lock('Un admin solo banea usuarios sin rol') :
        banned ? h('form', { class: 'form row', onsubmit: (e) => {
          e.preventDefault()
          const f = e.currentTarget
          act(f.querySelector('button'), 'unban_user', { user_id: u.id, reason: f.reason.value }, 'Usuario desbaneado.')
        } }, field('Motivo', h('input', { name: 'reason', maxlength: '300' })), h('button', { class: 'btn sm', type: 'submit' }, 'Desbanear'))
          : h('form', { class: 'form row', onsubmit: (e) => {
            e.preventDefault()
            const f = e.currentTarget
            if (!confirm(`¿Banear a ${u.email}? Se le cierran todas las sesiones (web y app).`)) return
            act(f.querySelector('button'), 'ban_user', { user_id: u.id, hours: f.hours.value, reason: f.reason.value }, 'Usuario baneado.')
          } },
          field('Duración', select('hours', { 24: '24 horas', 168: '7 días', 720: '30 días', '': 'Permanente' }, '168')),
          field('Motivo', h('input', { name: 'reason', maxlength: '300' })),
          h('button', { class: 'btn danger sm', type: 'submit' }, 'Banear')))

  return [
    h('a', { class: 'link back', href: '#usuarios' }, '← Usuarios'),
    head(u.email, d.profile?.display_name || null),
    h('div', { class: 'cols' },
      panel('Cuenta', h('dl', { class: 'kv' },
        h('div', null, h('dt', null, 'ID'), h('dd', { class: 'mono' }, u.id)),
        h('div', null, h('dt', null, 'Alta'), h('dd', null, fmtDateTime(u.created_at))),
        h('div', null, h('dt', null, 'Último acceso'), h('dd', null, fmtDateTime(u.last_sign_in_at))),
        h('div', null, h('dt', null, 'Entra con'), h('dd', null, (u.providers ?? []).join(', ') || '—')),
        h('div', null, h('dt', null, 'Email confirmado'), h('dd', null, u.confirmed ? 'Sí' : 'No')),
        h('div', null, h('dt', null, '2FA'), h('dd', null, u.mfa ? 'Activada' : 'No')))),
      planPanel, rolePanel, quotaPanel, banPanel,
      panel('Bugs que reportó', table([
        { label: 'Fecha', cell: (b) => fmtDate(b.created_at) },
        { label: 'Estado', cell: (b) => chip(BUG[b.status] ?? b.status, b.status) },
        { label: 'Descripción', wrap: true, cell: (b) => b.description },
      ], d.bugs, { onRow: (b) => go(`#bugs/${b.id}`), empty: 'Ninguno.' })),
    ),
    panel('Actividad del staff sobre esta cuenta', auditTable(d.activity)),
  ]
}

// ---------------------------------------------------------- roles (owner)
async function renderRoles() {
  if (me.role !== 'owner') return [head('Roles'), lock()]
  const s = await api('query', 'staff')
  const form = h('form', { class: 'form row', onsubmit: async (e) => {
    e.preventDefault()
    const f = e.currentTarget
    const btn = f.querySelector('button')
    try {
      const u = await busy(btn, () => findUser(f.email.value))
      const role = f.role.value
      if (!confirm(`¿Dar el rol ${ROLE[role]} a ${u.email}?`)) return
      act(btn, 'set_role', { user_id: u.id, role, expires_at: endOfDay(f.expires.value) }, 'Rol asignado.')
    } catch (err) { if (!(err instanceof GateError)) flash(err.message, 'err') }
  } },
  field('Email', h('input', { name: 'email', type: 'email', required: true })),
  field('Rol', select('role', { beta: 'Beta', admin: 'Admin' }, 'beta')),
  field('Vence (opcional)', h('input', { name: 'expires', type: 'date' })),
  h('button', { class: 'btn sm', type: 'submit' }, 'Dar rol'))
  return [
    head('Roles', 'Solo vos (owner) podés asignar roles. Nadie puede cambiar su propio rol. El rol owner solo se cambia por SQL.'),
    panel('Dar un rol', form, h('p', { class: 'note' }, 'Los admins tienen que activar la verificación en dos pasos la primera vez que entren al panel.')),
    table([
      { label: 'Usuario', cell: (r) => h('div', null, r.email, r.display_name ? h('div', { class: 'muted' }, r.display_name) : null) },
      { label: 'Rol', cell: (r) => h('span', null, roleChip(r.role), r.role && !r.effective_role ? h('div', { class: 'muted' }, 'vencido') : null) },
      { label: 'Vence', cell: (r) => (r.role_expires_at ? fmtDateTime(r.role_expires_at) : 'Nunca') },
      { label: '2FA', cell: (r) => (r.mfa ? chip('Activada', 'ok') : (r.role === 'owner' || r.role === 'admin') ? chip('Falta', 'denied') : h('span', { class: 'muted' }, '—')) },
    ], s.rows, { onRow: (r) => go(`#usuarios/${r.id}`) }),
  ]
}

// ---------------------------------------------------------- suscripciones
async function renderSuscripciones() {
  const s = await api('query', 'subscriptions')
  const form = h('form', { class: 'form row', onsubmit: async (e) => {
    e.preventDefault()
    const f = e.currentTarget
    const btn = f.querySelector('button')
    try {
      const u = await busy(btn, () => findUser(f.email.value))
      act(btn, 'grant_plan', { user_id: u.id, tier: f.tier.value, days: Number(f.days.value), reason: f.reason.value }, `Plan ${TIER[f.tier.value]} regalado a ${u.email}.`)
    } catch (err) { if (!(err instanceof GateError)) flash(err.message, 'err') }
  } },
  field('Email', h('input', { name: 'email', type: 'email', required: true })),
  field('Plan', select('tier', { full: 'Full', basic: 'Básico' }, 'full')),
  field(me.role === 'owner' ? 'Días' : 'Días (máx. 90)', h('input', { name: 'days', type: 'number', min: '1', max: me.role === 'owner' ? '3650' : '90', value: '30', required: true })),
  field('Motivo', h('input', { name: 'reason', maxlength: '300' })),
  h('button', { class: 'btn sm', type: 'submit' }, 'Dar plan'))
  return [
    head('Suscripciones', 'Planes pagos (Paddle) y planes gratis por tiempo.'),
    s.paddle ? null : h('p', { class: 'banner' }, 'Paddle todavía no está conectado. Cuando lo conectemos, acá aparecen las suscripciones pagas, y el owner va a poder hacer reembolsos.'),
    panel('Regalar un plan por tiempo', form, h('p', { class: 'note' }, 'Owner y admins pueden dar y quitar planes. Un admin puede dar hasta 90 días y no a otros admins ni al owner.')),
    panel('Planes regalados activos', table([
      { label: 'Usuario', cell: (g) => g.email },
      { label: 'Plan', cell: (g) => chip(TIER[g.tier], g.tier) },
      { label: 'Hasta', cell: (g) => fmtDate(g.ends_at) },
      { label: 'Motivo', wrap: true, cell: (g) => g.reason || '—' },
      { label: 'Lo dio', cell: (g) => g.granted_by || '—' },
      { label: '', cell: (g) => h('button', { class: 'btn ghost sm', type: 'button', onclick: (e) => {
        e.stopPropagation()
        if (confirm(`¿Quitar el plan ${TIER[g.tier]} a ${g.email}?`)) act(e.currentTarget, 'revoke_grant', { grant_id: g.id }, 'Plan quitado.')
      } }, 'Quitar') },
    ], s.grants, { empty: 'No hay planes regalados activos.' })),
    panel('Suscripciones pagas', table([
      { label: 'Usuario', cell: (p) => p.email },
      { label: 'Plan', cell: (p) => h('span', null, chip(TIER[p.plan] ?? p.plan, p.plan), ` ${p.billing === 'year' ? 'anual' : p.billing === 'month' ? 'mensual' : ''}`) },
      { label: 'Estado', cell: (p) => `${p.status}${p.cancel_at_period_end ? ' (se cancela)' : ''}` },
      { label: 'Hasta', cell: (p) => fmtDate(p.current_period_end) },
    ], s.paid, { onRow: (p) => go(`#usuarios/${p.user_id}`), empty: 'Todavía no hay suscripciones pagas.' })),
  ]
}

// ---------------------------------------------------------- precios y descuentos
async function renderPrecios() {
  const p = await api('query', 'prices')
  const owner = me.role === 'owner'
  const now = new Date()
  const discState = (d) => !d.active ? ['Terminado', 'denied'] : new Date(d.ends_at) < now ? ['Vencido', 'denied'] : new Date(d.starts_at) > now ? ['Programado', 'reviewing'] : ['Activo', 'ok']
  const newDiscount = h('form', { class: 'form row', onsubmit: (e) => {
    e.preventDefault()
    const f = e.currentTarget
    const applies = [...f.querySelectorAll('[name=applies]:checked')].map((x) => x.value)
    if (!applies.length) return flash('Elegí al menos un plan.', 'err')
    if (!f.starts.value || !f.ends.value) return flash('Poné las fechas de inicio y fin.', 'err')
    act(f.querySelector('button[type=submit]'), 'discount_save', {
      name: f.name.value, code: f.code.value, percent: Number(f.percent.value), applies_to: applies,
      starts_at: new Date(f.starts.value).toISOString(), ends_at: new Date(f.ends.value).toISOString(),
    }, 'Descuento creado.')
  } },
  field('Nombre del evento', h('input', { name: 'name', maxlength: '80', required: true, placeholder: 'Lanzamiento, Black Friday…' })),
  field('Código', h('input', { name: 'code', maxlength: '24', required: true, placeholder: 'LANZAMIENTO', style: 'text-transform:uppercase' })),
  field('% de descuento', h('input', { name: 'percent', type: 'number', min: '1', max: '90', value: '20', required: true })),
  field('Desde', h('input', { name: 'starts', type: 'datetime-local', required: true, value: toLocalInput(new Date().toISOString()) })),
  field('Hasta', h('input', { name: 'ends', type: 'datetime-local', required: true })),
  h('div', { class: 'form' }, Object.entries(PRICE).map(([id, t]) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'applies', value: id, checked: true }), t))),
  h('button', { class: 'btn sm', type: 'submit' }, 'Crear descuento'))
  return [
    head('Precios y descuentos', 'Precios en dólares. Solo el owner cambia precios.'),
    p.paddle ? null : h('p', { class: 'banner' }, 'Paddle todavía no está conectado: los precios y descuentos se guardan acá y los pasamos a Paddle cuando lo conectemos.'),
    panel('Precios', table([
      { label: 'Plan', cell: (r) => PRICE[r.id] ?? r.id },
      { label: 'Precio', cell: (r) => owner ? h('form', { class: 'form toolbar', onsubmit: (e) => {
        e.preventDefault()
        const f = e.currentTarget
        const cents = Math.round(Number(f.amount.value) * 100)
        if (!confirm(`¿Cambiar ${PRICE[r.id]} de ${money(r.amount_cents)} a ${money(cents)}?`)) return
        act(f.querySelector('button'), 'set_price', { id: r.id, amount_cents: cents }, 'Precio actualizado.')
      } }, h('input', { name: 'amount', type: 'number', min: '1', max: '1000', step: '0.01', value: (r.amount_cents / 100).toFixed(2), 'aria-label': `Precio ${PRICE[r.id]}`, style: 'max-width:120px' }), h('button', { class: 'btn ghost sm', type: 'submit' }, 'Guardar')) : money(r.amount_cents) },
      { label: 'Actualizado', cell: (r) => fmtDateTime(r.updated_at) },
    ], p.prices), owner ? null : lock()),
    panel('Descuentos por evento', table([
      { label: 'Evento', cell: (d) => h('div', null, d.name, h('div', { class: 'muted mono' }, d.code)) },
      { label: '%', num: true, cell: (d) => `${d.percent}%` },
      { label: 'Planes', wrap: true, cell: (d) => d.applies_to.map((x) => PRICE[x] ?? x).join(', ') },
      { label: 'Desde', cell: (d) => fmtDateTime(d.starts_at) },
      { label: 'Hasta', cell: (d) => fmtDateTime(d.ends_at) },
      { label: 'Estado', cell: (d) => { const [t, v] = discState(d); return chip(t, v) } },
      { label: '', cell: (d) => d.active && new Date(d.ends_at) > now ? h('button', { class: 'btn ghost sm', type: 'button', onclick: (e) => {
        if (confirm(`¿Terminar el descuento ${d.code} ahora?`)) act(e.currentTarget, 'discount_end', { id: d.id }, 'Descuento terminado.')
      } }, 'Terminar') : '' },
    ], p.discounts, { empty: 'No hay descuentos.' })),
    panel('Nuevo descuento', newDiscount),
  ]
}

// ---------------------------------------------------------- bugs
const bugsState = { status: '', q: '' }
async function renderBugs(id) {
  if (id) return renderBug(id)
  const j = await api('query', 'bugs', { status: bugsState.status || null, q: bugsState.q, limit: 100 })
  return [
    head('Reportes de bugs', 'Los que mandan los usuarios desde la app.'),
    h('form', { class: 'form toolbar', onsubmit: (e) => {
      e.preventDefault()
      bugsState.status = e.currentTarget.status.value
      bugsState.q = e.currentTarget.q.value
      route()
    } },
    h('label', { class: 'grow' }, 'Buscar', h('input', { name: 'q', type: 'search', value: bugsState.q, placeholder: 'texto o email' })),
    field('Estado', select('status', { '': 'Todos', ...BUG }, bugsState.status)),
    h('button', { class: 'btn sm', type: 'submit' }, 'Filtrar')),
    table([
      { label: '#', num: true, cell: (b) => b.id },
      { label: 'Fecha', cell: (b) => fmtDateTime(b.created_at) },
      { label: 'Estado', cell: (b) => chip(BUG[b.status] ?? b.status, b.status) },
      { label: 'Usuario', cell: (b) => b.email || '—' },
      { label: 'Descripción', wrap: true, cell: (b) => b.description },
      { label: 'Versión', cell: (b) => b.app_version || '—' },
    ], j.rows, { onRow: (b) => go(`#bugs/${b.id}`), empty: 'No hay reportes con ese filtro.' }),
  ]
}

async function renderBug(id) {
  const b = await api('query', 'bug', { id: Number(id) })
  const shot = typeof b.screenshot === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(b.screenshot) ? b.screenshot : null
  return [
    h('a', { class: 'link back', href: '#bugs' }, '← Reportes'),
    head(`Bug #${b.id}`, `${fmtDateTime(b.created_at)} · ${b.email || 'usuario borrado'} · ${b.app_version || 'versión ?'} · ${b.platform || ''}`),
    h('div', { class: 'cols' },
      panel('Descripción', h('pre', { class: 'box' }, b.description)),
      panel('Estado', h('form', { class: 'form', onsubmit: (e) => {
        e.preventDefault()
        const f = e.currentTarget
        act(f.querySelector('button'), 'bug_update', { id: b.id, status: f.status.value, staff_note: f.note.value }, 'Reporte actualizado.')
      } },
      field('Estado', select('status', BUG, b.status)),
      field('Nota del staff', h('textarea', { name: 'note', maxlength: '2000' }, b.staff_note ?? '')),
      h('button', { class: 'btn sm', type: 'submit' }, 'Guardar'))),
      shot ? panel('Captura', h('img', { class: 'shot', src: shot, alt: 'Captura del reporte' })) : null,
      b.recent_errors ? panel('Errores recientes', h('pre', { class: 'box' }, b.recent_errors)) : null,
      b.system_info ? panel('Sistema', h('pre', { class: 'box' }, JSON.stringify(b.system_info, null, 2))) : null,
    ),
  ]
}

// ---------------------------------------------------------- cuotas de IA
async function renderCuotas() {
  const l = await api('query', 'limits')
  const LABEL = { basic: 'Básico', full: 'Full', beta: 'Beta testers', admin: 'Admins' }
  const num = (v) => (v == null ? '' : v)
  return [
    head('Cuotas de IA', 'Por mes. Vacío = ilimitado. Si alguien tiene plan y rango, se usa lo más alto. El owner no tiene límites.'),
    panel('Por plan y rango', table([
      { label: 'Rango', cell: (r) => LABEL[r.scope] ?? r.scope },
      { label: 'Plantillas · Mensajes · Roto IA', cell: (r) => (r.scope === 'admin' && me.role !== 'owner')
        ? h('span', null, `${r.template ?? '∞'} · ${r.chat ?? '∞'} · ${r.roto ?? '∞'} `, lock())
        : h('form', { class: 'form toolbar', onsubmit: (e) => {
          e.preventDefault()
          const f = e.currentTarget
          act(f.querySelector('button'), 'set_rank_limits', { scope: r.scope, template: f.template.value, chat: f.chat.value, roto: f.roto.value }, `Cuotas de ${LABEL[r.scope]} guardadas.`)
        } },
        h('input', { name: 'template', type: 'number', min: '0', value: num(r.template), placeholder: '∞', 'aria-label': 'Plantillas', style: 'max-width:110px' }),
        h('input', { name: 'chat', type: 'number', min: '0', value: num(r.chat), placeholder: '∞', 'aria-label': 'Mensajes', style: 'max-width:110px' }),
        h('input', { name: 'roto', type: 'number', min: '0', value: num(r.roto), placeholder: '∞', 'aria-label': 'Roto IA', style: 'max-width:110px' }),
        h('button', { class: 'btn ghost sm', type: 'submit' }, 'Guardar')) },
    ], l.ranks)),
    panel('Ajustes por usuario', table([
      { label: 'Usuario', cell: (o) => o.email },
      { label: 'Plantillas', num: true, cell: (o) => o.template ?? 'del plan' },
      { label: 'Mensajes', num: true, cell: (o) => o.chat ?? 'del plan' },
      { label: 'Roto IA', num: true, cell: (o) => o.roto ?? 'del plan' },
      { label: 'Vence', cell: (o) => (o.expires_at ? fmtDate(o.expires_at) : 'Nunca') },
      { label: 'Nota', wrap: true, cell: (o) => o.note || '—' },
    ], l.overrides, { onRow: (o) => go(`#usuarios/${o.user_id}`), empty: 'Nadie tiene ajustes. Se cargan desde el detalle de cada usuario.' })),
  ]
}

// ---------------------------------------------------------- versiones y descargas
async function renderVersiones() {
  const r = await api('query', 'releases')
  const total = r.rows.reduce((a, x) => a + x.downloads, 0)
  const max = Math.max(1, ...r.history.map((x) => Number(x.total)))
  const refresh = h('button', { class: 'btn sm', type: 'button', onclick: (e) => busy(e.currentTarget, async () => {
    try { await api('query', 'releases', { refresh: true }); flash('Descargas actualizadas desde GitHub.'); route() } catch (err) { if (!(err instanceof GateError)) flash(err.message, 'err') }
  }) }, 'Actualizar desde GitHub')
  return [
    head('Versiones y descargas', r.rows.length ? `Total ${fmtNum(total)} descargas · datos del ${fmtDate(r.rows[0]?.day)}` : 'Todavía no se leyeron las descargas.', refresh),
    r.history.length > 1 ? panel('Descargas totales por día', h('div', { class: 'bars' }, r.history.map((x) => h('i', { style: `height:${Math.max(2, (x.total / max) * 100)}%`, title: `${fmtDate(x.day)}: ${x.total}` })))) : null,
    table([
      { label: 'Versión', cell: (x) => x.version.replace(/^desktop-/, '') },
      { label: 'Archivo', wrap: true, cell: (x) => x.asset },
      { label: 'Descargas', num: true, cell: (x) => fmtNum(x.downloads) },
      { label: 'Publicada', cell: (x) => fmtDate(x.published_at) },
    ], r.rows, { empty: 'Tocá "Actualizar desde GitHub".' }),
  ]
}

// ---------------------------------------------------------- actividad (auditoría)
const auditState = { q: '', outcome: '', rows: [], done: false }
// Detalle legible: "rol: — → beta · vence: 04 dic 26"; el JSON completo queda en el tooltip.
const DETAIL_KEY = {
  role: 'rol', role_expires_at: 'vence', tier: 'plan', ends_at: 'hasta', until: 'hasta', reason: 'motivo', hours: 'horas',
  price: 'precio', code: 'código', name: 'nombre', percent: '%', active: 'activo', starts_at: 'desde', template: 'plantillas',
  chat: 'mensajes', roto: 'roto', scope: 'rango', note: 'nota', expires_at: 'vence', rows: 'filas', status: 'estado',
  staff_note: 'nota', days: 'días', banned_until: 'baneado hasta', applies_to: 'aplica a',
  before_cents: 'antes', after_cents: 'ahora',
}
const WHY = { 'not staff': 'La cuenta no es owner ni admin.', 'owner only (function)': 'Solo el owner puede hacer esto.' }
const DETAIL_HIDE = new Set(['session', 'grant_id', 'discount_id', 'id', 'user_id', 'updated_by', 'updated_at', 'created_at', 'created_by', 'is_admin'])
const REASON = { logout: 'salió', idle: 'inactividad', max_age: 'más de 8 h', reauth: 'pidió código' }
const detailVal = (k, v) => {
  if (v == null || v === '') return '—'
  if (k.endsWith('_cents')) return money(v)
  if (k === 'reason' && REASON[v]) return REASON[v]
  if (k === 'role') return ROLE[v] ?? v
  if (k === 'tier') return TIER[v] ?? v
  if (k === 'price') return PRICE[v] ?? v
  if (k === 'applies_to' && Array.isArray(v)) return v.map((x) => PRICE[x] ?? x).join(', ')
  if (typeof v === 'boolean') return v ? 'sí' : 'no'
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return fmtDateTime(v)
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}
const detailKey = (k) => DETAIL_KEY[k] ?? k.replace(/_cents$/, '').replace(/_/g, ' ')
function detailText(d) {
  if (!d || typeof d !== 'object') return ''
  if (d.why) return WHY[d.why] ?? String(d.why)
  const pairs = Object.entries(d).filter(([k]) => k !== 'before' && k !== 'after' && !DETAIL_HIDE.has(k))
  const out = pairs.map(([k, v]) => `${detailKey(k)}: ${detailVal(k, v)}`)
  if ('before' in d || 'after' in d) {
    const b = d.before ?? {}, a = d.after ?? {}
    const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])]
      .filter((k) => !DETAIL_HIDE.has(k) && JSON.stringify(b[k] ?? null) !== JSON.stringify(a[k] ?? null))
    for (const k of keys) out.push(`${detailKey(k)}: ${detailVal(k, b[k])} → ${detailVal(k, a[k])}`)
    if (!d.before) out.push('nuevo')
    else if (!d.after) out.push('quitado')
  }
  const s = out.join(' · ')
  return s.length > 200 ? `${s.slice(0, 199)}…` : s
}
function auditTable(rows) {
  const summary = (d) => detailText(d)
  return table([
    { label: 'Fecha', cell: (a) => fmtDateTime(a.at) },
    { label: 'Quién', cell: (a) => h('div', null, a.actor_email || '—', a.actor_role ? h('div', { class: 'muted' }, ROLE[a.actor_role] ?? a.actor_role) : null) },
    { label: 'Acción', cell: (a) => ACTION[a.action] ?? a.action },
    { label: 'Resultado', cell: (a) => chip(OUTCOME[a.outcome] ?? a.outcome, a.outcome) },
    { label: 'Sobre', cell: (a) => a.target_email || '—' },
    { label: 'Detalle', wrap: true, cell: (a) => h('span', { class: 'muted', title: a.details && Object.keys(a.details).length ? JSON.stringify(a.details, null, 1) : null }, summary(a.details)) },
    { label: 'IP', cell: (a) => h('span', { class: 'mono muted' }, a.ip || '') },
  ], rows, { empty: 'Sin actividad.' })
}
async function renderActividad() {
  const load = async (more) => {
    const before = more ? auditState.rows.at(-1)?.id : null
    const j = await api('query', 'audit', { q: auditState.q, outcome: auditState.outcome || null, limit: 100, before_id: before })
    auditState.rows = more ? auditState.rows.concat(j.rows) : j.rows
    auditState.done = j.rows.length < 100
  }
  await load(false)
  const box = h('div', null, auditTable(auditState.rows))
  const moreBtn = h('button', { class: 'btn ghost sm', type: 'button', hidden: auditState.done, onclick: (e) => busy(e.currentTarget, async () => {
    try { await load(true); box.replaceChildren(auditTable(auditState.rows)); moreBtn.hidden = auditState.done } catch (err) { if (!(err instanceof GateError)) flash(err.message, 'err') }
  }) }, 'Cargar más')
  return [
    head('Actividad', 'Cada acción del staff queda registrada y no se puede borrar ni editar.'),
    h('form', { class: 'form toolbar', onsubmit: (e) => {
      e.preventDefault()
      auditState.q = e.currentTarget.q.value
      auditState.outcome = e.currentTarget.outcome.value
      route()
    } },
    h('label', { class: 'grow' }, 'Buscar', h('input', { name: 'q', type: 'search', value: auditState.q, placeholder: 'acción o email' })),
    field('Resultado', select('outcome', { '': 'Todos', ok: 'OK', denied: 'Denegados', error: 'Errores' }, auditState.outcome)),
    h('button', { class: 'btn sm', type: 'submit' }, 'Filtrar')),
    box,
    moreBtn,
  ]
}

// ------------------------------------------------------------------ inicio
;(async () => {
  const { data } = await sb.auth.getSession()
  if (!data.session) return showLogin()
  await enter()
})()
