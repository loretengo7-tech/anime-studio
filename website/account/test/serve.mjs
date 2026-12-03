// Servidor estático que imita Netlify: aplica _headers y sirve /dir/ → /dir/index.html
import http from 'node:http'
import { readFileSync, statSync, existsSync } from 'node:fs'
import { join, extname, normalize } from 'node:path'
const root = process.argv[2], port = Number(process.argv[3] || 8787)
const rules = []
let cur = null
for (const line of readFileSync(join(root, '_headers'), 'utf8').split('\n')) {
  if (!line.trim()) continue
  if (!/^\s/.test(line)) { cur = { re: new RegExp('^' + line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'), headers: {} }; rules.push(cur) }
  else { const i = line.indexOf(':'); cur.headers[line.slice(0, i).trim()] = line.slice(i + 1).trim() }
}
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.jpg': 'image/jpeg', '.png': 'image/png' }
http.createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let file = normalize(join(root, path))
  if (!file.startsWith(root)) { res.writeHead(403).end(); return }
  if (existsSync(file) && statSync(file).isDirectory()) {
    if (!path.endsWith('/')) { res.writeHead(301, { Location: path + '/' }).end(); return }
    file = join(file, 'index.html')
  }
  if (!existsSync(file)) { res.writeHead(404).end('not found'); return }
  const h = { 'Content-Type': types[extname(file)] || 'application/octet-stream' }
  for (const r of rules) if (r.re.test(path)) Object.assign(h, r.headers)
  res.writeHead(200, h).end(readFileSync(file))
}).listen(port, () => console.log('serving', root, 'on', port))
