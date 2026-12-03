// Build de /cuenta/, /admin/, las páginas legales (/terminos/, /privacidad/, /reembolsos/)
// y la CSS que se suma a la home → ../site/
//   npm install && npm run build
// JS y CSS salen con hash en el nombre (se cachean 1 año, ver ../site/_headers).
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const site = join(here, '..', 'site')
const hash = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 10)

async function bundle(entry, loader) {
  const r = await build({
    entryPoints: [join(here, 'src', entry)],
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2020', 'chrome100', 'firefox100', 'safari15'],
    write: false,
    legalComments: 'none',
    external: ['./fonts/*'],
    loader,
  })
  return r.outputFiles[0].contents
}

// fuentes: las mismas de la home (copiadas para no depender de sus nombres con hash)
const fonts = {
  'archivo-latin.woff2': /^archivo-latin-wdth-normal-.*\.woff2$/,
  'archivo-latin-ext.woff2': /^archivo-latin-ext-wdth-normal-.*\.woff2$/,
  'jetbrains-mono-latin-400.woff2': /^jetbrains-mono-latin-400-normal-.*\.woff2$/,
  'jetbrains-mono-latin-600.woff2': /^jetbrains-mono-latin-600-normal-.*\.woff2$/,
}
const siteAssets = readdirSync(join(site, 'assets'))

// nunca debe salir una clave secreta en la web
function noSecrets(files) {
  for (const f of files) {
    const txt = readFileSync(f, 'utf8')
    // claves reales (no el texto "sb_secret_" que la librería usa para reconocer prefijos)
    if (/sb_secret_[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|SERVICE_ROLE_KEY|service_role_key/.test(txt)) throw new Error(`posible secreto en ${f}`)
    // JWT viejos: solo se acepta el rol anon
    for (const jwt of txt.match(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) ?? []) {
      const role = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).role
      if (role !== 'anon') throw new Error(`JWT con rol ${role} en ${f}`)
    }
  }
}

function copyFonts(assets) {
  mkdirSync(join(assets, 'fonts'), { recursive: true })
  for (const [name, re] of Object.entries(fonts)) {
    const src = siteAssets.find((f) => re.test(f))
    if (!src) throw new Error(`no encuentro la fuente ${name} en site/assets`)
    copyFileSync(join(site, 'assets', src), join(assets, 'fonts', name))
  }
}

/** Arma una página: site/<dir>/index.html + assets/<prefijo>-<hash>.js/.css + fuentes. */
async function page({ dir, prefix, js: jsEntry, css: cssEntry, html: htmlEntry }) {
  const out = join(site, dir)
  const assets = join(out, 'assets')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(assets, { recursive: true })

  const js = await bundle(jsEntry)
  const css = await bundle(cssEntry, { '.css': 'css' })
  const jsName = `${prefix}-${hash(js)}.js`
  const cssName = `${prefix}-${hash(css)}.css`
  writeFileSync(join(assets, jsName), js)
  writeFileSync(join(assets, cssName), css)

  copyFonts(assets)

  const html = readFileSync(join(here, 'src', htmlEntry), 'utf8').replace('__JS__', jsName).replace('__CSS__', cssName)
  writeFileSync(join(out, 'index.html'), html)

  noSecrets([join(assets, jsName), join(assets, cssName), join(out, 'index.html')])
  console.log(`${dir}/ listo: ${jsName} (${(js.length / 1024).toFixed(0)} KB), ${cssName} (${(css.length / 1024).toFixed(1)} KB)`)
}

await page({ dir: 'cuenta', prefix: 'cuenta', js: 'main.js', css: 'cuenta.css', html: 'index.html' })
await page({ dir: 'admin', prefix: 'admin', js: 'admin/main.js', css: 'admin/admin.css', html: 'admin/index.html' })

/** Páginas legales: HTML estático sin JS, con una CSS compartida en /legal/assets/. */
async function legal() {
  const pages = ['terminos', 'privacidad', 'reembolsos']
  const assets = join(site, 'legal', 'assets')
  rmSync(join(site, 'legal'), { recursive: true, force: true })
  mkdirSync(assets, { recursive: true })
  const css = await bundle('legal/legal.css', { '.css': 'css' })
  const cssName = `legal-${hash(css)}.css`
  writeFileSync(join(assets, cssName), css)
  copyFonts(assets)
  const layout = readFileSync(join(here, 'src', 'legal', 'layout.html'), 'utf8')
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  const outs = []
  for (const name of pages) {
    const src = readFileSync(join(here, 'src', 'legal', `${name}.html`), 'utf8')
    const title = src.match(/<!-- title: (.+?) -->/)?.[1]
    const desc = src.match(/<!-- desc: (.+?) -->/)?.[1]
    if (!title || !desc) throw new Error(`falta title/desc en legal/${name}.html`)
    const body = src.replace(/<!-- (title|desc): .+? -->\n/g, '')
    let html = layout.replace('__TITLE__', esc(title)).replace('__DESC__', esc(desc)).replace('__CSS__', cssName).replace('__BODY__', body)
    for (const p of pages) html = html.replace(`__CUR_${p}__`, p === name ? ' aria-current="page"' : '')
    if (/__[A-Z_a-z]+__/.test(html)) throw new Error(`quedó un marcador sin reemplazar en ${name}`)
    mkdirSync(join(site, name), { recursive: true })
    writeFileSync(join(site, name, 'index.html'), html)
    outs.push(join(site, name, 'index.html'))
  }
  noSecrets([join(assets, cssName), ...outs])
  console.log(`legal listo: ${pages.map((p) => `/${p}/`).join(' ')} + ${cssName}`)
}

/** CSS que se suma a la home (planes, contacto, footer): site/assets/home-<hash>.css + <link> en index.html. */
async function home() {
  const css = await bundle('home/home.css', { '.css': 'css' })
  const cssName = `home-${hash(css)}.css`
  for (const f of readdirSync(join(site, 'assets'))) if (/^home-.+\.css$/.test(f) && f !== cssName) rmSync(join(site, 'assets', f))
  writeFileSync(join(site, 'assets', cssName), css)
  const idx = join(site, 'index.html')
  const html = readFileSync(idx, 'utf8')
  const re = /href="\.\/assets\/home-[^"]+\.css"/
  if (!re.test(html)) throw new Error('no encuentro el <link> de home-*.css en site/index.html')
  writeFileSync(idx, html.replace(re, `href="./assets/${cssName}"`))
  noSecrets([join(site, 'assets', cssName), idx])
  console.log(`home listo: ${cssName}`)
}

await legal()
await home()
