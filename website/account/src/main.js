/**
 * AnimeStudio — página de cuenta (animestudio.online/cuenta/)
 *
 * Registro, inicio de sesión, recuperar contraseña, Google (si está activado en Supabase)
 * y el panel "Mi cuenta" (plan, rol, descarga). Usa las MISMAS cuentas que la app de PC.
 *
 * Seguridad: acá solo va la clave *publishable* (pública por diseño, la misma de la app).
 * Los datos los protege RLS: cada usuario solo puede LEER su perfil y su suscripción;
 * el plan y el rol los escribe únicamente el servidor. Nunca poner claves secretas acá.
 */
import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL = 'https://wiowdniuhuilukmflvhp.supabase.co'
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_toiSHL6KD3IL0qqkS-mKFA_FoFvFu6m'
const REPO = 'loretengo7-tech/anime-studio'
/** Respaldo si la API de GitHub no responde (límite de 60 consultas/hora por IP): página del último release. */
const RELEASES_PAGE = `https://github.com/${REPO}/releases/latest`
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`
/** Adónde vuelven los links de los emails (tiene que estar en Auth → URL Configuration). */
const ACCOUNT_URL = new URL('/cuenta/', location.origin).href
const MIN_PASSWORD = 8
/** También lo lee la home para mostrar "Mi cuenta" en el header. */
const STORAGE_KEY = 'animestudio-web:auth'

const $ = (sel) => document.querySelector(sel)

// ------------------------------------------------------------------ links de email
// Confirmar cuenta / recuperar contraseña llegan con #access_token=… (flujo implicit, igual que
// la app de PC) o con ?token_hash=…. Los errores (#error_description=…) se muestran y se limpian.
const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''))
const queryParams = new URLSearchParams(location.search)
const urlParam = (k) => hashParams.get(k) ?? queryParams.get(k)
const linkType = urlParam('type')
const tokenHash = queryParams.get('token_hash')
const hadAuthLink = !!(hashParams.get('access_token') || tokenHash || urlParam('error_description') || urlParam('error_code'))
let linkError = null
if (urlParam('error_description') || urlParam('error_code')) {
  linkError = translate({ code: urlParam('error_code'), message: urlParam('error_description') || '' })
  history.replaceState(null, '', location.pathname)
}

const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { flowType: 'implicit', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true, storageKey: STORAGE_KEY },
})

// ------------------------------------------------------------------ mensajes en español

function translate(error) {
  const code = String(error?.code || '')
  const m = String(error?.message || error || '')
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(m)) return 'Email o contraseña incorrectos.'
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(m)) return 'Primero confirmá tu email: revisá la bandeja de entrada (y spam).'
  if (code === 'user_already_exists' || code === 'email_exists' || /already registered|already exists/i.test(m)) return 'Ya hay una cuenta con ese email. Iniciá sesión.'
  if (code === 'otp_expired' || /expired|invalid.*link|link.*invalid/i.test(m)) return 'El link expiró o ya se usó. Pedí uno nuevo.'
  if (code === 'same_password' || /different from the old/i.test(m)) return 'La contraseña nueva tiene que ser distinta de la anterior.'
  if (code === 'weak_password' || (/password/i.test(m) && /characters|weak|short|pwned|leaked/i.test(m))) return `Usá una contraseña más segura (mínimo ${MIN_PASSWORD} caracteres, que no sea común).`
  if (code === 'reauthentication_needed' || /reauthenticat/i.test(m)) return 'Por seguridad, cerrá sesión, volvé a entrar y cambiá la contraseña enseguida.'
  if (code === 'signup_disabled' || /signups? not allowed|signup.*disabled/i.test(m)) return 'El registro está cerrado por ahora.'
  if (code === 'email_address_invalid' || /email address.*invalid|invalid.*email/i.test(m)) return 'Ese email no es válido.'
  if (code === 'email_address_not_authorized' || /not authorized/i.test(m)) return 'No pudimos enviar el email a esa dirección. Escribinos y lo resolvemos.'
  if (/rate limit|too many|over_.*_limit/i.test(code + ' ' + m)) return 'Demasiados intentos. Esperá unos minutos y probá de nuevo.'
  if (code === 'provider_disabled' || /provider is not enabled/i.test(m)) return 'Ese método de inicio de sesión no está activado.'
  if (/failed to fetch|network|load failed/i.test(m)) return 'No hay conexión con el servidor. Revisá tu internet y probá de nuevo.'
  if (code === 'access_denied') return 'Se canceló el inicio de sesión.'
  return m || 'Algo salió mal. Probá de nuevo.'
}

// ------------------------------------------------------------------ vistas

const VIEWS = ['loading', 'auth', 'forgot', 'sent', 'newpass', 'account']
function show(name) {
  for (const v of VIEWS) $(`#v-${v}`).hidden = v !== name
  document.body.dataset.view = name
}
function say(el, text, kind = 'err') {
  el.textContent = text || ''
  el.dataset.kind = kind
  el.hidden = !text
}
/** Deshabilita el formulario mientras corre la acción. */
async function busy(form, fn) {
  const btn = form.querySelector('button[type=submit]')
  const fields = [...form.elements]
  fields.forEach((f) => (f.disabled = true))
  btn?.setAttribute('aria-busy', 'true')
  try { await fn() } finally {
    fields.forEach((f) => (f.disabled = false))
    btn?.removeAttribute('aria-busy')
  }
}
const short = (name) => (name.length > 32 ? name.slice(0, 31) + '…' : name)
const fmtDate = (iso) => (iso ? new Intl.DateTimeFormat('es', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso)) : '')

// ------------------------------------------------------------------ entrar / crear cuenta

let tab = 'login'
function setTab(next) {
  tab = next
  for (const b of document.querySelectorAll('[data-tab]')) {
    const on = b.dataset.tab === next
    b.setAttribute('aria-selected', String(on))
    b.tabIndex = on ? 0 : -1
  }
  $('#f-login').hidden = next !== 'login'
  $('#f-signup').hidden = next !== 'signup'
  say($('#login-msg'), '')
  say($('#signup-msg'), '')
  $('#btn-resend').hidden = true
}
for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => setTab(b.dataset.tab))
$('.tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  setTab(tab === 'login' ? 'signup' : 'login')
  document.querySelector(`[data-tab="${tab}"]`).focus()
})

function showAuth() {
  show('auth')
  if (linkError) { setTab('login'); say($('#login-msg'), linkError); linkError = null }
}

$('#f-login').addEventListener('submit', (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const email = form.email.value.trim()
  const password = form.password.value
  say($('#login-msg'), '')
  $('#btn-resend').hidden = true
  void busy(form, async () => {
    const { error } = await sb.auth.signInWithPassword({ email, password })
    if (error) {
      say($('#login-msg'), translate(error))
      if (error.code === 'email_not_confirmed' || /not confirmed/i.test(error.message)) $('#btn-resend').hidden = false
      return
    }
    form.password.value = ''
  })
})

$('#btn-resend').addEventListener('click', async () => {
  const email = $('#f-login').email.value.trim()
  const { error } = await sb.auth.resend({ type: 'signup', email, options: { emailRedirectTo: ACCOUNT_URL } })
  say($('#login-msg'), error ? translate(error) : `Te reenviamos el email de confirmación a ${email}.`, error ? 'err' : 'ok')
  $('#btn-resend').hidden = true
})

$('#f-signup').addEventListener('submit', (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const name = form.name.value.trim()
  const email = form.email.value.trim()
  const password = form.password.value
  if (password.length < MIN_PASSWORD) { say($('#signup-msg'), `La contraseña tiene que tener al menos ${MIN_PASSWORD} caracteres.`); return }
  if (password !== form.password2.value) { say($('#signup-msg'), 'Las contraseñas no coinciden.'); return }
  say($('#signup-msg'), '')
  void busy(form, async () => {
    const { data, error } = await sb.auth.signUp({
      email, password,
      options: { emailRedirectTo: ACCOUNT_URL, data: name ? { display_name: name.slice(0, 60) } : {} },
    })
    if (error) { say($('#signup-msg'), translate(error)); return }
    form.reset()
    if (data.session) return // sin confirmación por email: onAuthStateChange muestra el panel
    showSent('Confirmá tu cuenta',
      `Te mandamos un link a ${email}. Abrilo para activar la cuenta y volvés acá. ` +
      'Si ya tenías una cuenta con ese email, no llega nada: iniciá sesión o recuperá la contraseña.')
  })
})

// ------------------------------------------------------------------ Google (solo si está activado)

async function checkGoogle() {
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/settings`, { headers: { apikey: SUPABASE_PUBLISHABLE_KEY } })
    const s = await r.json()
    $('#google').hidden = !s?.external?.google
  } catch { /* sin Google: queda oculto */ }
}
$('#btn-google').addEventListener('click', async () => {
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: ACCOUNT_URL } })
  if (error) say($(tab === 'login' ? '#login-msg' : '#signup-msg'), translate(error))
})

// ------------------------------------------------------------------ recuperar contraseña

$('#go-forgot').addEventListener('click', () => {
  $('#f-forgot').email.value = $('#f-login').email.value
  say($('#forgot-msg'), '')
  show('forgot')
  $('#f-forgot').email.focus()
})
for (const b of document.querySelectorAll('[data-back]')) b.addEventListener('click', () => { setTab('login'); showAuth() })

$('#f-forgot').addEventListener('submit', (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const email = form.email.value.trim()
  void busy(form, async () => {
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: ACCOUNT_URL })
    if (error) { say($('#forgot-msg'), translate(error)); return }
    showSent('Revisá tu email',
      `Si hay una cuenta con ${email}, te llega un link para crear una contraseña nueva. ` +
      'Sirve también para la app de PC. Mirá en spam si no aparece.')
  })
})

function showSent(title, text) {
  $('#sent-title').textContent = title
  $('#sent-text').textContent = text
  show('sent')
}

// ------------------------------------------------------------------ contraseña nueva (link de recuperación)

let recovering = linkType === 'recovery' && !linkError
$('#f-newpass').addEventListener('submit', (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const password = form.password.value
  if (password.length < MIN_PASSWORD) { say($('#newpass-msg'), `La contraseña tiene que tener al menos ${MIN_PASSWORD} caracteres.`); return }
  if (password !== form.password2.value) { say($('#newpass-msg'), 'Las contraseñas no coinciden.'); return }
  void busy(form, async () => {
    const { error } = await sb.auth.updateUser({ password })
    if (error) { say($('#newpass-msg'), translate(error)); return }
    form.reset()
    recovering = false
    const { data } = await sb.auth.getSession()
    if (data.session) await renderAccount(data.session, 'Listo: contraseña nueva guardada. Usala también en la app de PC.')
  })
})
$('#newpass-skip').addEventListener('click', async () => {
  recovering = false
  const { data } = await sb.auth.getSession()
  if (data.session) await renderAccount(data.session)
  else showAuth()
})

// ------------------------------------------------------------------ panel "Mi cuenta"

let currentUser = null
let downloadReady = false

const ROLE_LABEL = { owner: 'Owner', admin: 'Admin', beta: 'Beta tester' }

/** Plan según la función `ai` (la misma fuente que usa la app de PC). */
async function loadStatus() {
  try {
    const { data, error } = await sb.functions.invoke('ai', { body: { action: 'status' } })
    if (error || !data || typeof data !== 'object') return null
    return data
  } catch { return null }
}

/** Lectura directa (RLS: solo las filas propias). Sirve de respaldo si la función no responde. */
async function loadRows(uid) {
  const [p, s] = await Promise.all([
    sb.from('profiles').select('display_name, role, role_expires_at, is_admin, created_at').eq('id', uid).maybeSingle(),
    sb.from('subscriptions').select('status, plan, current_period_end').eq('user_id', uid).maybeSingle(),
  ])
  return { profile: p.data ?? null, sub: s.data ?? null }
}

/** Misma regla que el servidor, para cuando la función no responde (sin planes regalados: esos solo los ve el servidor). */
function planFromRows({ profile, sub }) {
  let role = profile?.role ?? (profile?.is_admin ? 'admin' : null)
  if (role && profile?.role_expires_at && new Date(profile.role_expires_at) <= new Date()) role = null
  const st = sub?.status ?? 'none'
  const active = st === 'active' || st === 'trialing' || (st === 'canceled' && !!sub?.current_period_end && new Date(sub.current_period_end) > new Date())
  const paid = active ? sub?.plan ?? 'full' : null
  const tier = paid === 'full' || role ? 'full' : paid
  const source = paid === 'full' ? 'paddle' : role ? 'role' : paid ? 'paddle' : null
  return { role, pro: !!tier, tier, source, status: st, periodEnd: sub?.current_period_end ?? null, used: null, limits: undefined }
}

async function renderAccount(session, flash = '') {
  const user = session.user
  const first = currentUser?.id !== user.id
  currentUser = user
  show('account')
  say($('#account-msg'), flash, 'ok')
  const meta = user.user_metadata || {}
  $('#a-name').textContent = short(meta.display_name || meta.full_name || meta.name || user.email.split('@')[0])
  $('#a-email').textContent = user.email
  $('#a-since').textContent = fmtDate(user.created_at)
  const providers = user.app_metadata?.providers || [user.app_metadata?.provider].filter(Boolean)
  $('#a-nopass').hidden = providers.includes('email')
  if (first) { $('#a-plan').textContent = '…'; $('#a-role').textContent = '…'; $('#a-plan-note').textContent = ''; $('#a-ai').hidden = true }
  if (!downloadReady) { downloadReady = true; void renderDownload() }

  const [status, rows] = await Promise.all([loadStatus(), loadRows(user.id)])
  if (currentUser?.id !== user.id) return
  if (rows.profile?.display_name) $('#a-name').textContent = short(rows.profile.display_name)
  const plan = status ?? planFromRows(rows)
  if (!status && !rows.profile) {
    $('#a-plan').textContent = '—'
    $('#a-role').textContent = '—'
    $('#a-plan-note').textContent = 'No pudimos leer tu plan ahora. Recargá la página en un rato.'
    return
  }
  renderPlan(plan, rows)
}

const TIER_LABEL = { basic: 'Básico', full: 'Full' }

function renderPlan(plan, rows) {
  const role = plan.role ?? null
  // respuestas viejas de la función (sin "tier"): cualquier plan era el completo
  const tier = plan.tier !== undefined ? plan.tier : plan.pro ? 'full' : null
  const source = plan.source !== undefined ? plan.source : plan.pro ? (role && !['active', 'trialing', 'canceled', 'past_due'].includes(plan.status) ? 'role' : 'paddle') : null
  const name = `AnimeStudio ${TIER_LABEL[tier] ?? ''}`.trim()
  let label, note
  if (plan.status === 'past_due' && source === 'paddle') { label = name; note = `Pago pendiente: actualizá tu método de pago para no perder ${TIER_LABEL[tier] ?? 'tu plan'}.` }
  else if (source === 'paddle' && plan.status === 'trialing') { label = `${name} · prueba`; note = plan.periodEnd ? `La prueba termina el ${fmtDate(plan.periodEnd)}.` : '' }
  else if (source === 'paddle' && plan.status === 'canceled') { label = name; note = `Cancelada. Seguís con ${TIER_LABEL[tier]} hasta el ${fmtDate(plan.periodEnd)}.` }
  else if (source === 'paddle') { label = name; note = plan.periodEnd ? `Se renueva el ${fmtDate(plan.periodEnd)}.` : '' }
  else if (source === 'grant') { label = `${name} · regalado`; note = plan.grantEnd ? `Te regalaron el plan ${TIER_LABEL[tier]} hasta el ${fmtDate(plan.grantEnd)}.` : '' }
  else if (source === 'role' || (role && tier)) { label = `${TIER_LABEL[tier] ?? 'Full'} (incluido por tu rol)`; note = '' }
  else { label = 'Sin plan'; note = 'Todavía no tenés un plan. Muy pronto vas a poder comprar Básico o Full acá.' }
  $('#a-plan').textContent = label
  $('#a-plan-note').textContent = note
  $('#a-card').dataset.pro = String(!!tier)

  // rol
  let roleText = role ? ROLE_LABEL[role] || role : 'Usuario'
  const exp = plan.roleExpiresAt ?? rows.profile?.role_expires_at
  if (role && role !== 'owner' && exp) roleText += ` · hasta el ${fmtDate(exp)}`
  $('#a-role').textContent = roleText
  $('#a-role').dataset.role = role || 'user'

  // uso de IA del mes (solo con plan). "quota" trae null = ilimitado; "limits" es lo que lee la app.
  const ai = $('#a-ai')
  if (tier && plan.used && plan.limits !== undefined) {
    const q = plan.quota !== undefined ? plan.quota : plan.limits
    const of = (k) => (q?.[k] == null || q[k] >= 999999 ? '∞' : q[k])
    ai.hidden = false
    ai.textContent = plan.limits === null
      ? 'IA sin límite'
      : `IA este mes: ${plan.used.template}/${of('template')} plantillas · ${plan.used.chat}/${of('chat')} mensajes${q && q.roto != null && q.roto < 999999 ? ` · ${plan.used.roto ?? 0}/${q.roto} roto IA` : ''}`
  } else ai.hidden = true
}

$('#f-password').addEventListener('submit', (e) => {
  e.preventDefault()
  const form = e.currentTarget
  const password = form.password.value
  if (password.length < MIN_PASSWORD) { say($('#password-msg'), `Mínimo ${MIN_PASSWORD} caracteres.`); return }
  if (password !== form.password2.value) { say($('#password-msg'), 'Las contraseñas no coinciden.'); return }
  void busy(form, async () => {
    const { error } = await sb.auth.updateUser({ password })
    if (error) { say($('#password-msg'), translate(error)); return }
    form.reset()
    say($('#password-msg'), 'Contraseña guardada. Usala también en la app de PC.', 'ok')
    $('#a-nopass').hidden = true
  })
})

// "local": cierra la sesión solo en este navegador (no te saca de la app de PC).
$('#btn-signout').addEventListener('click', () => sb.auth.signOut({ scope: 'local' }))

// ------------------------------------------------------------------ descarga (GitHub Releases, tags desktop-vX.Y.Z)

async function latestRelease() {
  try {
    const cached = JSON.parse(sessionStorage.getItem('as-release') || 'null')
    if (cached && Date.now() - cached.t < 10 * 60e3) return cached.r
  } catch { /* ignore */ }
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, { headers: { Accept: 'application/vnd.github+json' } })
  if (!res.ok) throw new Error(`GitHub ${res.status}`)
  const list = await res.json()
  const ok = (a) => a && typeof a.browser_download_url === 'string' && a.browser_download_url.startsWith(DOWNLOAD_PREFIX)
  for (const rel of Array.isArray(list) ? list : []) {
    if (rel.draft || rel.prerelease || !/^desktop-v\d+\.\d+\.\d+$/.test(rel.tag_name || '')) continue
    const setup = (rel.assets || []).find((a) => /-Setup\.exe$/i.test(a.name))
    if (!ok(setup)) continue
    const portable = (rel.assets || []).find((a) => /-portable\.exe$/i.test(a.name))
    const r = {
      version: rel.tag_name.replace(/^desktop-v/, ''),
      setup: { url: setup.browser_download_url, size: setup.size },
      portable: ok(portable) ? { url: portable.browser_download_url, size: portable.size } : null,
      date: rel.published_at,
    }
    try { sessionStorage.setItem('as-release', JSON.stringify({ t: Date.now(), r })) } catch { /* ignore */ }
    return r
  }
  return null
}

async function renderDownload() {
  const btn = $('#dl-btn')
  const info = $('#dl-info')
  const portable = $('#dl-portable')
  try {
    const r = await latestRelease()
    if (!r) throw new Error('sin release')
    btn.href = r.setup.url
    info.textContent = `Versión ${r.version} · Windows 10/11 · ${Math.round(r.setup.size / 1048576)} MB`
    if (r.portable) { portable.href = r.portable.url; portable.hidden = false }
  } catch {
    btn.href = RELEASES_PAGE
    info.textContent = 'Windows 10/11 · en la página que se abre, bajá el archivo AnimeStudio-…-Setup.exe.'
  }
}

// ------------------------------------------------------------------ arranque

sb.auth.onAuthStateChange((event, session) => {
  if (location.href.endsWith('#')) history.replaceState(null, '', location.pathname + location.search)
  // diferido: dentro del callback no conviene llamar a otras funciones de supabase
  setTimeout(() => {
    if (event === 'PASSWORD_RECOVERY') { recovering = true; show('newpass'); return }
    if (!session) {
      currentUser = null
      if (event === 'INITIAL_SESSION' && hadAuthLink && !linkError && !tokenHash) linkError = 'El link expiró o ya se usó. Pedí uno nuevo.'
      if (event === 'INITIAL_SESSION' && tokenHash) return // lo resuelve verifyOtp
      showAuth()
      return
    }
    if (recovering) { show('newpass'); $('#f-newpass').password.focus(); return }
    if (event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') return
    if (event === 'SIGNED_IN' && currentUser?.id === session.user.id) return
    const welcome = linkType === 'signup' && hadAuthLink && !currentUser ? '¡Email confirmado! Tu cuenta está lista.' : ''
    void renderAccount(session, welcome)
  }, 0)
})

// links con ?token_hash=… (si se personalizan las plantillas de email)
if (tokenHash) {
  const type = queryParams.get('type') || 'email'
  history.replaceState(null, '', location.pathname)
  recovering = type === 'recovery'
  void sb.auth.verifyOtp({ token_hash: tokenHash, type }).then(({ error }) => {
    if (error) { recovering = false; linkError = translate(error); showAuth() }
  })
}

void checkGoogle()
