/**
 * Prueba en el navegador de la home (planes, contacto, footer) y de las páginas legales,
 * lo que revisa Paddle antes de aprobar el dominio. Uso:
 *   node test/serve.mjs ../site 8787 &
 *   node test/site-e2e.cjs [shotsDir]
 */
const { chromium } = require('playwright')
const fs = require('node:fs')

const BASE = process.env.BASE || 'http://localhost:8787'
const SHOTS = process.argv[2] || 'shots-site'
fs.mkdirSync(SHOTS, { recursive: true })
const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: 'localhost,127.0.0.1' } : undefined

let failed = 0
const ok = (cond, name, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); if (!cond) failed++ }
const LEGAL = [
  { path: '/terminos/', h1: 'Términos y condiciones', en: 'Terms and Conditions' },
  { path: '/privacidad/', h1: 'Política de privacidad', en: 'Privacy Policy' },
  { path: '/reembolsos/', h1: 'Política de reembolsos', en: 'Refund Policy' },
]
const BANNED = /web dev|desarrollador web|por encargo|tu página|landing page|portfolio|iphone|android|en el navegador/i

function watch(page, bag) {
  page.on('pageerror', (e) => bag.errors.push(String(e)))
  page.on('console', (m) => {
    const t = m.text()
    if (/Content Security Policy|Refused to/i.test(t)) bag.csp.push(t)
    else if (m.type() === 'error' && !/Failed to load resource|ERR_|net::|youtube|postimg|cloudfront|googlevideo|doubleclick/i.test(t)) bag.errors.push(t)
  })
}

;(async () => {
  const browser = await chromium.launch({ proxy })

  // ------------------------------------------------------------------ home (escritorio)
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await ctx.newPage()
    const bag = { errors: [], csp: [] }
    watch(page, bag)
    const res = await page.goto(BASE + '/', { waitUntil: 'load' })
    ok(res.status() === 200, 'home: 200')
    await page.waitForTimeout(6000) // intro + escena 3D
    ok(/Motion graphics para anime/.test(await page.title()), 'home: título nuevo', await page.title())

    const visible = await page.evaluate(() => document.body.innerText)
    const bad = visible.match(BANNED)
    ok(!bad, 'home: sin servicios web ni plataformas que no se venden', bad ? bad[0] : '')
    ok(await page.locator('#menu a[data-k="dev"]').innerText() === 'Planes', 'menú: "Planes"')
    ok(await page.locator('#hireForm').isHidden(), 'formulario de proyectos oculto')
    ok(await page.locator('#dev .bento').isHidden(), 'widgets de web dev ocultos')

    // planes
    await page.evaluate(() => document.querySelector('#planes').scrollIntoView())
    await page.waitForTimeout(2500)
    const plans = await page.locator('#planes').innerText()
    for (const p of ['US$ 13', 'US$ 129', 'US$ 25', 'US$ 219']) ok(plans.includes(p), `planes: precio ${p}`)
    ok(/Paddle\.com/.test(plans) && /Merchant of Record/.test(plans), 'planes: menciona Paddle como Merchant of Record')
    ok((await page.locator('.plan-table tbody tr').count()) === 16, 'planes: tabla con las 16 filas')
    const revealed = await page.evaluate(() => [...document.querySelectorAll('#planes [data-reveal]')].filter((e) => e.classList.contains('in')).length)
    ok(revealed >= 3, 'planes: aparecen con la animación de la home', `${revealed} visibles`)
    await page.screenshot({ path: `${SHOTS}/10-planes.png` })
    await page.locator('.plan-table').screenshot({ path: `${SHOTS}/11-tabla.png` })

    // contacto
    await page.evaluate(() => document.querySelector('#contacto').scrollIntoView())
    await page.waitForTimeout(2000)
    const contact = await page.locator('#contacto').innerText()
    ok(contact.includes('developeravaritia@gmail.com'), 'contacto: email visible')
    ok(await page.locator('#contacto a[href="mailto:developeravaritia@gmail.com"]').count() === 1, 'contacto: link mailto')
    for (const l of LEGAL) ok(await page.locator(`#contacto a[href="${l.path}"]`).count() === 1, `contacto: link a ${l.path}`)
    await page.screenshot({ path: `${SHOTS}/12-contacto.png` })

    // faq
    const faq = await page.locator('#faq').textContent()
    ok(/US\$ 13 por mes/.test(faq) && /30 días/.test(faq) && /Paddle/.test(faq), 'FAQ: precio, reembolso y Paddle')

    // footer
    for (const l of LEGAL) ok(await page.locator(`footer a[href="${l.path}"]`).count() === 1, `footer: link a ${l.path}`)
    ok(await page.locator('footer a[href^="mailto:"]').count() === 1, 'footer: email')
    await page.evaluate(() => document.querySelector('footer').scrollIntoView())
    await page.waitForTimeout(1200)
    await page.screenshot({ path: `${SHOTS}/13-footer.png` })

    // la escena 3D y el resto del JS siguen funcionando
    const hud = await page.locator('#hudS').innerText()
    ok(/FAQ|PLANES|COMING/i.test(hud), 'el JS de la home sigue vivo (HUD)', hud)
    ok(!bag.errors.length, 'home: sin errores de JS', bag.errors.slice(0, 3).join(' | '))

    // menú "Planes" lleva a la sección
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(800)
    await page.locator('#menu a[data-k="dev"]').click()
    await page.waitForTimeout(3500)
    const top = await page.evaluate(() => document.querySelector('#dev').getBoundingClientRect().top)
    ok(Math.abs(top) < 200, 'menú "Planes" lleva a la sección', `top ${Math.round(top)}`)
    await ctx.close()
  }

  // ------------------------------------------------------------------ home (celular)
  {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    const page = await ctx.newPage()
    const bag = { errors: [], csp: [] }
    watch(page, bag)
    await page.goto(BASE + '/', { waitUntil: 'load' })
    await page.waitForTimeout(6000)
    await page.evaluate(() => document.querySelector('#planes').scrollIntoView())
    await page.waitForTimeout(2500)
    const sw = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    ok(sw <= 1, 'celular: sin scroll horizontal', `${sw}px`)
    await page.screenshot({ path: `${SHOTS}/20-movil-planes.png` })
    await page.evaluate(() => document.querySelector('.plan.full').scrollIntoView())
    await page.waitForTimeout(1500)
    await page.screenshot({ path: `${SHOTS}/21-movil-full.png` })
    await page.evaluate(() => { const t = document.querySelector('.plan-table'); window.scrollBy(0, t.getBoundingClientRect().top - 80) })
    await page.waitForTimeout(1800)
    const tblOver = await page.evaluate(() => { const t = document.querySelector('.plan-table'); return t.scrollWidth - t.clientWidth })
    ok(tblOver <= 1, 'celular: la tabla de planes entra sin deslizar', `${tblOver}px`)
    await page.screenshot({ path: `${SHOTS}/21b-movil-tabla.png` })
    await page.evaluate(() => document.querySelector('#contacto').scrollIntoView())
    await page.waitForTimeout(1800)
    await page.screenshot({ path: `${SHOTS}/22-movil-contacto.png` })
    ok(!bag.errors.length, 'celular: sin errores de JS', bag.errors.slice(0, 3).join(' | '))
    await ctx.close()
  }

  // ------------------------------------------------------------------ páginas legales
  for (const [i, l] of LEGAL.entries()) {
    for (const mobile of [false, true]) {
      const ctx = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true } : { viewport: { width: 1280, height: 900 } })
      const page = await ctx.newPage()
      const bag = { errors: [], csp: [] }
      watch(page, bag)
      const res = await page.goto(BASE + l.path, { waitUntil: 'networkidle' })
      const tag = `${l.path}${mobile ? ' (celular)' : ''}`
      if (!mobile) {
        ok(res.status() === 200, `${tag}: 200`)
        const csp = res.headers()['content-security-policy'] || ''
        ok(/default-src 'none'/.test(csp) && /frame-ancestors 'none'/.test(csp), `${tag}: CSP estricta`)
        ok((await page.locator('h1').innerText()).replace(/\s+/g, ' ').toLowerCase() === l.h1.toLowerCase(), `${tag}: título`, await page.locator('h1').innerText())
        ok(await page.locator(`.legal-nav a[href="${l.path}"][aria-current="page"]`).count() === 1, `${tag}: marca la página actual`)
        const text = await page.locator('main').innerText()
        ok(/Merchant of Record/.test(text) || l.path === '/privacidad/', `${tag}: Paddle como Merchant of Record`)
        ok(text.includes('developeravaritia@gmail.com') && /Luis Caballero/.test(text), `${tag}: responsable y contacto`)
        ok(await page.locator('#en').count() === 1 && (await page.locator('#en h2').textContent()).includes(l.en), `${tag}: versión en inglés`)
        if (l.path === '/reembolsos/') ok(/30 días/.test(text) && /30 days/.test(text), `${tag}: 30 días`)
        if (l.path === '/terminos/') ok(/Our order process is conducted by our online reseller Paddle\.com/.test(text), `${tag}: texto estándar de Paddle (inglés)`)
        // fuentes y estilos propios cargados
        const font = await page.evaluate(() => document.fonts.check('900 16px "Archivo Variable"'))
        ok(font, `${tag}: fuente de la home cargada`)
        // links internos responden
        const hrefs = await page.evaluate(() => [...new Set([...document.querySelectorAll('a[href^="/"]')].map((a) => a.getAttribute('href').split('#')[0]))])
        for (const h of hrefs) {
          const r = await page.request.get(BASE + h)
          if (r.status() !== 200) ok(false, `${tag}: link ${h}`, String(r.status()))
        }
        await page.screenshot({ path: `${SHOTS}/3${i}-${l.path.replace(/\//g, '')}.png` })
      } else {
        const sw = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
        ok(sw <= 1, `${tag}: sin scroll horizontal`, `${sw}px`)
        if (i === 0) await page.screenshot({ path: `${SHOTS}/40-movil-terminos.png` })
      }
      ok(!bag.csp.length, `${tag}: sin violaciones de CSP`, bag.csp.slice(0, 2).join(' | '))
      ok(!bag.errors.length, `${tag}: sin errores`, bag.errors.slice(0, 2).join(' | '))
      await ctx.close()
    }
  }

  // ------------------------------------------------------------------ /cuenta/: links legales
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
    const page = await ctx.newPage()
    const bag = { errors: [], csp: [] }
    watch(page, bag)
    await page.goto(BASE + '/cuenta/', { waitUntil: 'networkidle' })
    for (const l of LEGAL) ok(await page.locator(`footer a[href="${l.path}"]`).count() === 1, `/cuenta/: footer con ${l.path}`)
    await page.locator('[data-tab="signup"]').click()
    ok(await page.locator('#f-signup a[href="/terminos/"]').isVisible(), '/cuenta/: "al crear tu cuenta aceptás los Términos"')
    await page.screenshot({ path: `${SHOTS}/50-cuenta-registro.png` })
    ok(!bag.csp.length, '/cuenta/: sin violaciones de CSP', bag.csp.slice(0, 2).join(' | '))
    ok(!bag.errors.length, '/cuenta/: sin errores', bag.errors.slice(0, 2).join(' | '))
    await ctx.close()
  }

  await browser.close()
  console.log(failed ? `\n${failed} FALLARON` : '\nTODO OK')
  process.exit(failed ? 1 : 0)
})()
