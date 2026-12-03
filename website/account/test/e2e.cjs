/**
 * Prueba de punta a punta de /cuenta/ contra el Supabase REAL (login, sesión, cambio de
 * contraseña, link de recuperación, panel) + casos simulados (registro, recuperar, roles,
 * Google) para no mandar emails. Uso:
 *   node test/serve.mjs ../site 8787 &   (servidor que aplica _headers como Netlify)
 *   TEST_EMAIL=… TEST_PASSWORD=… node test/e2e.cjs [shotsDir]
 * El usuario de prueba tiene que existir y estar confirmado; al final queda con la misma contraseña.
 */
const { chromium, devices } = require('playwright')
const fs = require('node:fs')
const path = require('node:path')

const BASE = process.env.BASE || 'http://localhost:8787'
const ORIG = process.env.ORIG || '' // opcional: home original para comparar el header
const EMAIL = process.env.TEST_EMAIL
const PASS = process.env.TEST_PASSWORD
const PASS2 = PASS + 'x2'
const SHOTS = process.argv[2] || 'shots'
// opcional: JSON de /releases (p. ej. `gh api repos/…/releases?per_page=30`) por si la IP agotó el límite de GitHub
const RELEASES = process.env.RELEASES_JSON || ''
fs.mkdirSync(SHOTS, { recursive: true })

let failed = 0
const ok = (cond, name, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!cond) failed++ }
const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } : undefined

;(async () => {
  const browser = await chromium.launch({ proxy })
  const cspViolations = []
  const pageErrors = []
  async function newPage(ctxOpts = {}) {
    const ctx = await browser.newContext({ deviceScaleFactor: 1, ...ctxOpts })
    const page = await ctx.newPage()
    if (RELEASES) await page.route('https://api.github.com/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: fs.readFileSync(RELEASES) }))
    page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) cspViolations.push(`${page.url()}: ${m.text()}`) })
    page.on('pageerror', (e) => { if (page.url().includes('/cuenta/')) pageErrors.push(`${page.url()}: ${e.message}`) })
    page.on('dialog', (d) => { pageErrors.push(`dialog: ${d.message()}`); void d.dismiss() })
    return { ctx, page }
  }
  const view = (page) => page.evaluate(() => document.body.dataset.view)
  const waitView = (page, v, timeout = 15000) => page.waitForFunction((v) => document.body.dataset.view === v, v, { timeout })
  const text = (page, sel) => page.locator(sel).textContent()

  // ---------------------------------------------------------------- home
  {
    const { ctx, page } = await newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(BASE + '/')
    const a = page.locator('#navAccount')
    ok((await a.getAttribute('href')) === '/cuenta/', 'home: botón Cuenta apunta a /cuenta/')
    ok((await text(page, '#navAccount span')) === 'Cuenta', 'home: dice "Cuenta" sin sesión')
    await page.waitForTimeout(5000)
    await page.screenshot({ path: path.join(SHOTS, 'home-desktop.png'), clip: { x: 0, y: 0, width: 1440, height: 140 } })
    if (ORIG) {
      await page.goto(ORIG + '/'); await page.waitForTimeout(5000)
      await page.screenshot({ path: path.join(SHOTS, 'home-desktop-original.png'), clip: { x: 0, y: 0, width: 1440, height: 140 } })
    }
    await ctx.close()
    const m = await newPage({ ...devices['iPhone 13'] })
    await m.page.goto(BASE + '/'); await m.page.waitForTimeout(5000)
    const box = await m.page.locator('.nav-end').boundingBox()
    ok(box && box.x + box.width <= 390 + 0.5, 'home móvil: los dos botones entran en pantalla', JSON.stringify(box))
    await m.page.screenshot({ path: path.join(SHOTS, 'home-mobile.png'), clip: { x: 0, y: 0, width: 390, height: 120 } })
    await m.ctx.close()
  }

  // ---------------------------------------------------------------- link de email vencido que cae en la home
  {
    const { ctx, page } = await newPage()
    await page.goto(BASE + '/#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired')
    await waitView(page, 'auth')
    ok(new URL(page.url()).pathname === '/cuenta/', 'home → /cuenta/ con link de email', page.url())
    ok(!page.url().includes('#'), 'el error se limpia de la URL')
    ok(/expiró/.test(await text(page, '#login-msg')), 'muestra "el link expiró"', await text(page, '#login-msg'))
    const res = await page.request.get(BASE + '/cuenta/')
    ok(/frame-ancestors 'none'/.test(res.headers()['content-security-policy'] || ''), 'CSP en /cuenta/')
    await ctx.close()
  }

  // ---------------------------------------------------------------- formularios (simulados, sin emails)
  {
    const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(BASE + '/cuenta/')
    await waitView(page, 'auth')
    ok(await page.locator('#google').isHidden(), 'Google oculto (no está activado en Supabase)')
    await page.screenshot({ path: path.join(SHOTS, 'cuenta-login.png'), fullPage: true })
    for (const w of [1280, 390]) {
      await page.setViewportSize({ width: w, height: 900 })
      const card = await page.locator('#v-auth .card').boundingBox(), head = await page.locator('#v-auth h1').boundingBox()
      ok(head.width <= card.width + 1 && Math.abs(card.x + card.width / 2 - w / 2) < 2, `login ${w}px: título dentro de la tarjeta y centrado`, JSON.stringify({ card, head }))
    }
    await page.setViewportSize({ width: 1280, height: 900 })

    // contraseña incorrecta (real)
    await page.fill('#f-login [name=email]', EMAIL)
    await page.fill('#f-login [name=password]', 'incorrecta-123')
    await page.click('#f-login button[type=submit]')
    await page.waitForSelector('#login-msg:not([hidden])')
    ok(/incorrectos/.test(await text(page, '#login-msg')), 'login con contraseña mal → mensaje', await text(page, '#login-msg'))

    // registro: validaciones
    await page.click('[data-tab=signup]')
    await page.fill('#f-signup [name=email]', 'nuevo@ejemplo.com')
    await page.fill('#f-signup [name=password]', 'corta')
    await page.fill('#f-signup [name=password2]', 'corta')
    await page.click('#f-signup button[type=submit]')
    ok(/al menos 8/.test(await text(page, '#signup-msg')), 'registro: contraseña corta')
    await page.fill('#f-signup [name=password]', 'unaclave-larga-1')
    await page.fill('#f-signup [name=password2]', 'otra-clave-larga')
    await page.click('#f-signup button[type=submit]')
    ok(/no coinciden/.test(await text(page, '#signup-msg')), 'registro: no coinciden')
    await page.screenshot({ path: path.join(SHOTS, 'cuenta-signup.png'), fullPage: true })

    // registro simulado
    let signupReq = null
    await page.route('**/auth/v1/signup**', async (route) => {
      signupReq = { url: route.request().url(), body: route.request().postDataJSON() }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: '00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: '', email: 'nuevo@ejemplo.com', identities: [{}], user_metadata: {}, app_metadata: {}, created_at: new Date().toISOString() }) })
    })
    await page.fill('#f-signup [name=name]', 'Nuevo')
    await page.fill('#f-signup [name=password2]', 'unaclave-larga-1')
    await page.click('#f-signup button[type=submit]')
    await waitView(page, 'sent')
    ok(/nuevo@ejemplo\.com/.test(await text(page, '#sent-text')), 'registro → "revisá tu email"')
    ok(signupReq && decodeURIComponent(signupReq.url).includes('redirect_to=' + BASE + '/cuenta/'), 'registro: el link vuelve a /cuenta/', signupReq && signupReq.url)
    ok(signupReq?.body?.data?.display_name === 'Nuevo', 'registro: guarda el nombre')
    await page.screenshot({ path: path.join(SHOTS, 'cuenta-sent.png'), fullPage: true })

    // recuperar simulado
    let recoverUrl = null
    await page.route('**/auth/v1/recover**', async (route) => { recoverUrl = route.request().url(); await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) })
    await page.click('#v-sent [data-back]')
    await page.fill('#f-login [name=email]', EMAIL)
    await page.click('#go-forgot')
    ok((await page.inputValue('#f-forgot [name=email]')) === EMAIL, 'recuperar: copia el email')
    await page.click('#f-forgot button[type=submit]')
    await waitView(page, 'sent')
    ok(recoverUrl && decodeURIComponent(recoverUrl).includes('redirect_to=' + BASE + '/cuenta/'), 'recuperar: el link vuelve a /cuenta/')

    // Google simulado
    await page.route('**/auth/v1/settings', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ external: { email: true, google: true } }) }))
    let authorizeUrl = null
    await page.route('**/auth/v1/authorize**', async (route) => { authorizeUrl = route.request().url(); await route.fulfill({ status: 200, contentType: 'text/html', body: 'google' }) })
    await page.goto(BASE + '/cuenta/')
    await waitView(page, 'auth')
    ok(await page.locator('#google').isVisible(), 'Google aparece solo cuando está activado')
    await page.click('#btn-google')
    await page.waitForURL('**/auth/v1/authorize**')
    ok(/provider=google/.test(authorizeUrl) && decodeURIComponent(authorizeUrl).includes('redirect_to=' + BASE + '/cuenta/'), 'Google → authorize con vuelta a /cuenta/')
    await ctx.close()
  }

  // ---------------------------------------------------------------- login real + panel
  let tokens
  {
    const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(BASE + '/cuenta/')
    await waitView(page, 'auth')
    await page.fill('#f-login [name=email]', EMAIL)
    await page.fill('#f-login [name=password]', PASS)
    await page.click('#f-login button[type=submit]')
    await waitView(page, 'account')
    await page.waitForFunction(() => document.querySelector('#a-plan').textContent !== '…')
    await page.waitForFunction(() => !/Buscando/.test(document.querySelector('#dl-info').textContent))
    ok((await text(page, '#a-email')) === EMAIL, 'panel: email')
    ok((await text(page, '#a-name')).startsWith('<img src=x onerror=alert(1)>') && (await page.locator('#a-name img').count()) === 0, 'panel: nombre se muestra como texto (sin XSS)', await text(page, '#a-name'))
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'panel: sin scroll horizontal')
    ok((await text(page, '#a-plan')) === 'Sin plan', 'panel: plan real', await text(page, '#a-plan'))
    ok((await text(page, '#a-role')) === 'Usuario', 'panel: rol real', await text(page, '#a-role'))
    const href = await page.getAttribute('#dl-btn', 'href')
    if (!RELEASES) ok(/^https:\/\/github\.com\/loretengo7-tech\/anime-studio\/releases\/(download\/desktop-v\d+\.\d+\.\d+\/AnimeStudio-[\d.]+-Setup\.exe|latest)$/.test(href), 'descarga: Setup.exe o respaldo', href)
    else {
      const want = JSON.parse(fs.readFileSync(RELEASES, 'utf8')).find((r) => /^desktop-v/.test(r.tag_name) && !r.draft && !r.prerelease).assets.find((a) => /-Setup\.exe$/.test(a.name)).browser_download_url
      ok(href === want, 'descarga: último Setup.exe (datos reales de GitHub)', href)
      ok(await page.locator('#dl-portable').isVisible(), 'descarga: portable')
    }
    console.log('      ', await text(page, '#dl-info'))
    await page.screenshot({ path: path.join(SHOTS, 'cuenta-panel.png'), fullPage: true })

    await page.reload()
    await waitView(page, 'account')
    ok(true, 'la sesión sigue después de recargar')
    await page.goto(BASE + '/')
    ok((await text(page, '#navAccount span')) === 'Mi cuenta', 'home: dice "Mi cuenta" con sesión')

    // cambiar contraseña (real)
    await page.goto(BASE + '/cuenta/')
    await waitView(page, 'account')
    await page.fill('#f-password [name=password]', PASS2)
    await page.fill('#f-password [name=password2]', PASS2)
    await page.click('#f-password button[type=submit]')
    await page.waitForSelector('#password-msg:not([hidden])')
    ok((await page.getAttribute('#password-msg', 'data-kind')) === 'ok', 'cambiar contraseña (real)', await text(page, '#password-msg'))

    // cerrar sesión (solo este navegador) y entrar con la nueva
    await page.click('#btn-signout')
    await waitView(page, 'auth')
    ok(!(await page.evaluate(() => localStorage.getItem('animestudio-web:auth'))), 'cerrar sesión borra la sesión local')
    await page.fill('#f-login [name=email]', EMAIL)
    await page.fill('#f-login [name=password]', PASS2)
    await page.click('#f-login button[type=submit]')
    await waitView(page, 'account')
    ok(true, 'entra con la contraseña nueva')
    tokens = JSON.parse(await page.evaluate(() => localStorage.getItem('animestudio-web:auth')))
    // móvil
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(300)
    await page.screenshot({ path: path.join(SHOTS, 'cuenta-panel-mobile.png'), fullPage: true })
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'panel móvil: sin scroll horizontal')
    ok((await page.locator('#dl-btn').boundingBox()).height < 60, 'panel móvil: botón de descarga en una línea')
    await ctx.close()
  }

  // ---------------------------------------------------------------- link de recuperación real (llega a la home, como desde la app)
  {
    const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 } })
    const h = new URLSearchParams({ access_token: tokens.access_token, expires_at: String(tokens.expires_at), expires_in: String(tokens.expires_in), refresh_token: tokens.refresh_token, token_type: 'bearer', type: 'recovery' })
    await page.goto(BASE + '/#' + h)
    await waitView(page, 'newpass')
    ok(page.url() === BASE + '/cuenta/', 'recuperación: home → /cuenta/ y saca el token de la URL', page.url())
    await page.screenshot({ path: path.join(SHOTS, 'cuenta-newpass.png'), fullPage: true })
    await page.fill('#f-newpass [name=password]', PASS)
    await page.fill('#f-newpass [name=password2]', PASS)
    await page.click('#f-newpass button[type=submit]')
    await waitView(page, 'account')
    ok(/contraseña nueva guardada/.test(await text(page, '#account-msg')), 'recuperación: guarda la contraseña y abre el panel')
    await ctx.close()
  }

  // ---------------------------------------------------------------- planes y roles (respuesta simulada de la función ai)
  {
    const cases = [
      { name: 'owner', status: { role: 'owner', isAdmin: true, pro: true, tier: 'full', source: 'role', status: 'none', periodEnd: null, used: { template: 3, chat: 9, roto: 0 }, limits: null, quota: null }, plan: 'Full (incluido por tu rol)', role: 'Owner', ai: 'IA sin límite' },
      { name: 'beta', status: { role: 'beta', isAdmin: false, pro: true, tier: 'full', source: 'role', status: 'none', periodEnd: null, roleExpiresAt: '2027-01-31T12:00:00Z', used: { template: 1, chat: 2, roto: 0 }, limits: { template: 25, chat: 150, roto: 999999 }, quota: { template: 25, chat: 150, roto: null } }, profile: { role: 'beta', role_expires_at: '2027-01-31T12:00:00Z' }, plan: 'Full (incluido por tu rol)', role: /^Beta tester · hasta el 31 de enero de 2027$/, ai: 'IA este mes: 1/25 plantillas · 2/150 mensajes' },
      { name: 'full pago', status: { role: null, isAdmin: false, pro: true, tier: 'full', source: 'paddle', status: 'active', billing: 'month', periodEnd: '2027-01-27T15:00:00Z', used: { template: 2, chat: 5, roto: 4 }, limits: { template: 100, chat: 1000, roto: 999999 }, quota: { template: 100, chat: 1000, roto: null } }, plan: 'AnimeStudio Full', role: 'Usuario', note: /Se renueva el 27 de enero de 2027/, ai: 'IA este mes: 2/100 plantillas · 5/1000 mensajes' },
      { name: 'básico pago', status: { role: null, isAdmin: false, pro: true, tier: 'basic', source: 'paddle', status: 'active', billing: 'year', periodEnd: '2027-12-01T15:00:00Z', used: { template: 2, chat: 5, roto: 3 }, limits: { template: 25, chat: 300, roto: 25 }, quota: { template: 25, chat: 300, roto: 25 } }, plan: 'AnimeStudio Básico', role: 'Usuario', note: /Se renueva el 1 de diciembre de 2027/, ai: 'IA este mes: 2/25 plantillas · 5/300 mensajes · 3/25 roto IA' },
      { name: 'regalado', status: { role: null, isAdmin: false, pro: true, tier: 'full', source: 'grant', status: 'none', grantEnd: '2027-01-15T15:00:00Z', grantTier: 'full', used: { template: 0, chat: 0, roto: 0 }, limits: { template: 100, chat: 1000, roto: 999999 }, quota: { template: 100, chat: 1000, roto: null } }, plan: 'AnimeStudio Full · regalado', role: 'Usuario', note: /Te regalaron el plan Full hasta el 15 de enero de 2027/ },
      { name: 'cancelada', status: { role: null, isAdmin: false, pro: true, tier: 'full', source: 'paddle', status: 'canceled', periodEnd: '2027-01-27T15:00:00Z', used: { template: 0, chat: 0, roto: 0 }, limits: { template: 100, chat: 1000, roto: 999999 } }, plan: 'AnimeStudio Full', note: /Cancelada\. Seguís con Full hasta el 27 de enero de 2027/ },
      { name: 'respuesta vieja (sin tier)', status: { role: null, isAdmin: false, pro: true, status: 'active', periodEnd: '2027-01-27T15:00:00Z', used: { template: 2, chat: 5 }, limits: { template: 30, chat: 200 } }, plan: 'AnimeStudio Full', role: 'Usuario', ai: 'IA este mes: 2/30 plantillas · 5/200 mensajes' },
      { name: 'función caída → lee las tablas', status: 'abort', plan: 'Sin plan', role: 'Usuario' },
    ]
    for (const c of cases) {
      const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 } })
      await page.route('**/functions/v1/ai', (route) => c.status === 'abort' ? route.abort() : route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(c.status) }))
      if (c.profile) {
        await page.route('**/rest/v1/profiles**', (route) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ display_name: 'Tester', is_admin: false, created_at: new Date().toISOString(), ...c.profile }) }))
      }
      await page.goto(BASE + '/cuenta/')
      await waitView(page, 'auth')
      await page.fill('#f-login [name=email]', EMAIL)
      await page.fill('#f-login [name=password]', PASS)
      await page.click('#f-login button[type=submit]')
      await waitView(page, 'account')
      await page.waitForFunction(() => document.querySelector('#a-plan').textContent !== '…')
      const plan = await text(page, '#a-plan'), role = await text(page, '#a-role'), note = await text(page, '#a-plan-note')
      const ai = (await page.locator('#a-ai').isVisible()) ? await text(page, '#a-ai') : null
      const match = (v, want) => want === undefined || (want instanceof RegExp ? want.test(v) : v === want)
      ok(match(plan, c.plan) && match(role, c.role) && match(note, c.note) && match(ai, c.ai), `rol/plan: ${c.name}`, `${plan} | ${role} | ${note} | ${ai}`)
      if (c.name === 'owner') await page.screenshot({ path: path.join(SHOTS, 'cuenta-panel-owner.png'), fullPage: true })
      await ctx.close()
    }
  }

  // respaldo de descarga cuando GitHub corta por límite
  {
    const { ctx, page } = await newPage({ viewport: { width: 1280, height: 900 } })
    await page.route('https://api.github.com/**', (route) => route.fulfill({ status: 403, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"message":"API rate limit exceeded"}' }))
    await page.goto(BASE + '/cuenta/')
    await waitView(page, 'auth')
    await page.fill('#f-login [name=email]', EMAIL)
    await page.fill('#f-login [name=password]', PASS)
    await page.click('#f-login button[type=submit]')
    await waitView(page, 'account')
    await page.waitForFunction(() => !/Buscando/.test(document.querySelector('#dl-info').textContent))
    ok((await page.getAttribute('#dl-btn', 'href')) === 'https://github.com/loretengo7-tech/anime-studio/releases/latest', 'descarga: respaldo si GitHub no responde')
    await ctx.close()
  }

  ok(cspViolations.length === 0, 'sin violaciones de CSP', cspViolations.join(' | '))
  ok(pageErrors.length === 0, 'sin errores de JS en /cuenta/', pageErrors.join(' | '))
  await browser.close()
  console.log(failed ? `\n${failed} FALLARON` : '\nTODO OK')
  process.exit(failed ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
