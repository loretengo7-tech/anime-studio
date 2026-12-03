// Build de la página /cuenta/ → ../site/cuenta/
//   npm install && npm run build
// JS y CSS salen con hash en el nombre (se cachean 1 año, ver ../site/_headers).
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const site = join(here, '..', 'site')
const out = join(site, 'cuenta')
const assets = join(out, 'assets')

rmSync(out, { recursive: true, force: true })
mkdirSync(join(assets, 'fonts'), { recursive: true })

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

const js = await bundle('main.js')
const css = await bundle('cuenta.css', { '.css': 'css' })
const jsName = `cuenta-${hash(js)}.js`
const cssName = `cuenta-${hash(css)}.css`
writeFileSync(join(assets, jsName), js)
writeFileSync(join(assets, cssName), css)

// fuentes: las mismas de la home (copiadas para no depender de sus nombres con hash)
const fonts = {
  'archivo-latin.woff2': /^archivo-latin-wdth-normal-.*\.woff2$/,
  'archivo-latin-ext.woff2': /^archivo-latin-ext-wdth-normal-.*\.woff2$/,
  'jetbrains-mono-latin-400.woff2': /^jetbrains-mono-latin-400-normal-.*\.woff2$/,
  'jetbrains-mono-latin-600.woff2': /^jetbrains-mono-latin-600-normal-.*\.woff2$/,
}
const siteAssets = readdirSync(join(site, 'assets'))
for (const [name, re] of Object.entries(fonts)) {
  const src = siteAssets.find((f) => re.test(f))
  if (!src) throw new Error(`no encuentro la fuente ${name} en site/assets`)
  copyFileSync(join(site, 'assets', src), join(assets, 'fonts', name))
}

const html = readFileSync(join(here, 'src', 'index.html'), 'utf8').replace('__JS__', jsName).replace('__CSS__', cssName)
writeFileSync(join(out, 'index.html'), html)

// nunca debe salir una clave secreta en la web
for (const f of [join(assets, jsName), join(out, 'index.html')]) {
  const txt = readFileSync(f, 'utf8')
  // claves reales (no el texto "sb_secret_" que la librería usa para reconocer prefijos)
  if (/sb_secret_[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|SERVICE_ROLE_KEY/.test(txt)) throw new Error(`posible secreto en ${f}`)
  // JWT viejos: solo se acepta el rol anon
  for (const jwt of txt.match(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) ?? []) {
    const role = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).role
    if (role !== 'anon') throw new Error(`JWT con rol ${role} en ${f}`)
  }
}
console.log(`cuenta/ listo: ${jsName} (${(js.length / 1024).toFixed(0)} KB), ${cssName} (${(css.length / 1024).toFixed(1)} KB)`)
