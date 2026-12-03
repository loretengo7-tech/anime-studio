/**
 * Prueba en el navegador de /admin/ contra el Supabase REAL. Uso:
 *   node test/serve.mjs ../site 8787 &
 *   USERS=panel-test-users.json STATE=state.json node test/admin-e2e.cjs [shotsDir]
 * USERS: cuentas de prueba (owner sin 2FA, admin con 2FA de admin-api.mjs, usuario común).
 */
const { chromium } = require('playwright')
const fs = require('node:fs')
const path = require('node:path')
const { createHmac } = require('node:crypto')

const BASE = process.env.BASE || 'http://localhost:8787'
const users = JSON.parse(fs.readFileSync(process.env.USERS, 'utf8'))
const state = JSON.parse(fs.readFileSync(process.env.STATE, 'utf8'))
const SHOTS = process.argv[2] || 'shots-admin'
fs.mkdirSync(SHOTS, { recursive: true })

let failed = 0
const ok = (cond, name, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!cond) failed++ }
const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } : undefined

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
// no reusar el mismo código dos veces seguidas
const used = new Set()
async function freshCode(secret) {
  for (;;) {
    const c = totp(secret)
    if (!used.has(secret + c)) { used.add(secret + c); return c }
    await new Promise((r) => setTimeout(r, 2000))
  }
}

;(async () => {
  const browser = await chromium.launch({ proxy })
  const csp = []
  const errors = []
  async function newPage(opts = {}) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, ...opts })
    const page = await ctx.newPage()
    page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) csp.push(m.text()) })
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('dialog', (d) => d.accept())
    return { ctx, page }
  }
  const text = (page, sel) => page.locator(sel).first().innerText()
  const visible = (page, sel) => page.locator(sel).first().isVisible()
  async function login(page, who) {
    await page.goto(`${BASE}/admin/`)
    await page.waitForSelector('#v-login:not([hidden])')
    await page.fill('#f-login [name=email]', users[who].email)
    await page.fill('#f-login [name=password]', users[who].password)
    await page.click('#f-login button[type=submit]')
  }
  async function section(page, hash) {
    await page.evaluate((h) => { location.hash = h }, hash)
    // listo cuando la pantalla que se ve es la del hash actual (puede redirigir, p. ej. #roles → #resumen)
    await page.waitForFunction(() => {
      const [sec, param] = location.hash.replace(/^#/, '').split('/')
      const box = document.querySelector('#sec')
      return box.dataset.ready === `${sec}/${param ?? ''}` || (box.querySelector(':scope > p.msg') && box.dataset.where === `${sec}/${param ?? ''}`)
    }, null, { timeout: 20000 })
    await page.waitForTimeout(150)
  }

  // ---------------------------------------------------------------- headers
  {
    const r = await fetch(`${BASE}/admin/`)
    const h = r.headers
    ok(/script-src 'self'/.test(h.get('content-security-policy') || '') && /frame-ancestors 'none'/.test(h.get('content-security-policy')), 'CSP estricta en /admin/')
    ok(h.get('cache-control') === 'no-store' && /noindex/.test(h.get('x-robots-tag') || ''), '/admin/: no-store y noindex')
    const html = await r.text()
    ok(!/sb_secret_|service_role|sk-ant-/i.test(html), 'sin claves secretas en el HTML')
    const js = html.match(/\/admin\/assets\/(admin-[a-f0-9]+\.js)/)[1]
    const src = await (await fetch(`${BASE}/admin/assets/${js}`)).text()
    ok(!/sb_secret_[A-Za-z0-9]{8}|service_role_key|sk-ant-[A-Za-z0-9]/i.test(src), 'sin claves secretas en el JS')
  }

  // ---------------------------------------------------------------- usuario común
  {
    const { ctx, page } = await newPage()
    await login(page, 'user')
    await page.waitForSelector('#v-denied:not([hidden])', { timeout: 20000 })
    ok(true, 'usuario común: "esta cuenta no puede entrar"')
    ok(!(await visible(page, '#v-app')), 'usuario común: no ve el panel')
    await page.screenshot({ path: path.join(SHOTS, '01-sin-acceso.png') })
    await ctx.close()
  }

  // ---------------------------------------------------------------- owner: activar 2FA y recorrer todo
  {
    const { ctx, page } = await newPage()
    await login(page, 'owner')
    await page.waitForSelector('#v-enroll:not([hidden])', { timeout: 20000 })
    await page.waitForFunction(() => /^[A-Z2-7]{16,}$/.test(document.querySelector('#enroll-secret').textContent))
    const qr = await page.getAttribute('#enroll-qr', 'src')
    ok(/^data:image\/svg\+xml/.test(qr || ''), 'owner sin 2FA: muestra el QR')
    await page.screenshot({ path: path.join(SHOTS, '02-activar-2fa.png') })
    const secret = (await text(page, '#enroll-secret')).trim()
    await page.fill('#f-enroll [name=code]', '000000')
    await page.click('#f-enroll button[type=submit]')
    await page.waitForSelector('#enroll-msg:not([hidden])')
    ok(/incorrecto|vencido/i.test(await text(page, '#enroll-msg')), 'código mal: avisa', await text(page, '#enroll-msg'))
    await page.fill('#f-enroll [name=code]', await freshCode(secret))
    await page.click('#f-enroll button[type=submit]')
    await page.waitForSelector('#v-app:not([hidden])', { timeout: 20000 })
    ok((await text(page, '#who-role')) === 'Owner', 'owner: entra al panel')
    ok(await visible(page, '.side a[data-sec=roles]'), 'owner: ve "Roles"')
    state.ownerSecret = secret
    fs.writeFileSync(process.env.STATE, JSON.stringify(state, null, 1))

    const secs = ['resumen', 'usuarios', 'roles', 'suscripciones', 'precios', 'bugs', 'cuotas', 'versiones', 'actividad']
    for (const [i, s] of secs.entries()) {
      await section(page, `#${s}`)
      const err = await page.locator('#sec > p.msg').count()
      ok(err === 0, `owner: sección ${s}`, err ? await text(page, '#sec > p.msg') : '')
      await page.screenshot({ path: path.join(SHOTS, `1${i}-${s}.png`), fullPage: true })
      if (s === 'precios') ok(await page.locator('#sec input[name=amount]').count() === 4, 'owner: puede editar los 4 precios')
    }

    // detalle del usuario de prueba (nombre con HTML) → dar y quitar plan desde la UI
    await section(page, `#usuarios/${state.ids.user}`)
    ok(await page.locator('#sec img[src="x"]').count() === 0, 'detalle: el nombre con HTML se muestra como texto')
    await page.screenshot({ path: path.join(SHOTS, '20-usuario.png'), fullPage: true })
    const planForm = page.locator('#sec form', { has: page.locator('[name=tier]') }).first()
    await planForm.locator('[name=days]').fill('10')
    await planForm.locator('[name=reason]').fill('prueba e2e')
    await planForm.locator('button[type=submit]').click()
    await page.waitForSelector('#app-msg:not([hidden])')
    ok((await page.getAttribute('#app-msg', 'data-kind')) === 'ok', 'UI: regala un plan', await text(page, '#app-msg'))
    await page.waitForFunction(() => /regalado/.test(document.querySelector('#sec').innerText))
    await page.locator('#sec button', { hasText: 'Quitar' }).first().click()
    await page.waitForFunction(() => /Plan quitado/.test(document.querySelector('#app-msg').innerText))
    ok(true, 'UI: quita el plan (con confirmación)')

    // rol desde la UI y vuelta atrás
    const roleForm = page.locator('#sec form', { has: page.locator('select[name=role]') }).first()
    await roleForm.locator('select[name=role]').selectOption('beta')
    await roleForm.locator('button[type=submit]').click()
    await page.waitForFunction(() => /Rol actualizado/.test(document.querySelector('#app-msg').innerText))
    await page.waitForFunction(() => /Beta/.test(document.querySelector('#sec').innerText))
    ok(true, 'UI: owner da rol Beta')
    await page.locator('#sec form', { has: page.locator('select[name=role]') }).first().locator('select[name=role]').selectOption('')
    await page.locator('#sec form', { has: page.locator('select[name=role]') }).first().locator('button[type=submit]').click()
    await page.waitForFunction(() => /Rol actualizado/.test(document.querySelector('#app-msg').innerText))
    ok(true, 'UI: owner quita el rol')

    // su propio detalle: no puede cambiarse el rol
    await section(page, `#usuarios/${state.ids.owner}`)
    ok(/Nadie puede cambiar su propio rol/.test(await text(page, '#sec')), 'UI: owner no puede cambiar su propio rol')

    // bug real (solo ver)
    await section(page, '#bugs')
    const firstBug = page.locator('#sec tbody tr').first()
    if (await firstBug.count()) {
      await firstBug.click()
      await page.waitForFunction(() => /^Bug #/i.test(document.querySelector('#sec h1')?.innerText || ''), null, { timeout: 15000 })
      ok(true, 'bugs: abre el detalle')
      await page.screenshot({ path: path.join(SHOTS, '21-bug.png'), fullPage: true })
    }

    // móvil
    await page.setViewportSize({ width: 390, height: 844 })
    await section(page, '#resumen')
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'móvil: sin scroll horizontal')
    await page.screenshot({ path: path.join(SHOTS, '30-movil-resumen.png'), fullPage: true })
    await page.setViewportSize({ width: 1440, height: 900 })

    await page.click('#btn-logout')
    await page.waitForSelector('#v-login:not([hidden])')
    ok(/Cerraste la sesión/.test(await text(page, '#login-msg')), 'salir: vuelve al login')
    ok(await page.evaluate(() => !Object.keys(sessionStorage).some((k) => k.includes('auth'))), 'salir: borra la sesión del navegador')
    await ctx.close()
  }

  // ---------------------------------------------------------------- admin: código y permisos
  {
    const { ctx, page } = await newPage()
    await login(page, 'admin')
    await page.waitForSelector('#v-mfa:not([hidden])', { timeout: 20000 })
    ok(true, 'admin con 2FA: pide el código')
    await page.screenshot({ path: path.join(SHOTS, '03-codigo.png') })
    await page.fill('#f-mfa [name=code]', await freshCode(state.adminSecret))
    await page.click('#f-mfa button[type=submit]')
    await page.waitForSelector('#v-app:not([hidden])', { timeout: 20000 })
    ok((await text(page, '#who-role')) === 'Admin', 'admin: entra')
    ok(!(await visible(page, '.side a[data-sec=roles]')), 'admin: no ve "Roles"')
    await section(page, '#roles')
    ok((await page.$eval('#sec', (e) => e.dataset.sec)) === 'resumen' && (await page.evaluate(() => location.hash)) === '#resumen', 'admin: #roles lo manda al resumen')
    await section(page, '#precios')
    ok(await page.locator('#sec input[name=amount]').count() === 0 && /Solo el owner/.test(await text(page, '#sec')), 'admin: precios solo lectura')
    await page.screenshot({ path: path.join(SHOTS, '22-precios-admin.png'), fullPage: true })
    await section(page, `#usuarios/${state.ids.owner}`)
    ok(/Un admin no puede dar planes a owner ni admins/.test(await text(page, '#sec')), 'admin: no puede tocar al owner (UI)')
    await ctx.close()
  }

  // ---------------------------------------------------------------- inactividad (reloj simulado)
  {
    const { ctx, page } = await newPage()
    await page.clock.install()
    await login(page, 'admin')
    await page.waitForSelector('#v-mfa:not([hidden])', { timeout: 20000 })
    await page.fill('#f-mfa [name=code]', await freshCode(state.adminSecret))
    await page.click('#f-mfa button[type=submit]')
    await page.waitForSelector('#v-app:not([hidden])', { timeout: 20000 })
    await page.clock.fastForward('14:10')
    await page.waitForSelector('#idle:not([hidden])')
    ok(true, 'a los 14 min avisa que se va a cerrar')
    await page.screenshot({ path: path.join(SHOTS, '04-aviso-inactividad.png') })
    await page.clock.fastForward('01:00')
    await page.waitForSelector('#v-login:not([hidden])', { timeout: 20000 })
    ok(/inactividad/.test(await text(page, '#login-msg')), 'a los 15 min cierra la sesión', await text(page, '#login-msg'))
    await ctx.close()
  }

  ok(csp.length === 0, 'sin violaciones de CSP', csp.slice(0, 3).join(' | '))
  ok(errors.length === 0, 'sin errores de JS', errors.slice(0, 3).join(' | '))
  await browser.close()
  console.log(failed ? `\n${failed} FALLARON` : '\nTODO OK')
  process.exit(failed ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
