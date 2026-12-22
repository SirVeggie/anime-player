// Only the built UI and a small set of cached images are served. No native or PC API.
import { createServer } from 'node:http'
import { watch } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { browse } from '../pc-library.mjs'
import { readPoster } from '../pc-art.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const port = Number(process.env.PREVIEW_PORT) || 4196
const data = process.env.ANIME_PLAYER_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'anime-player')
const art = new Map()
const examples = []
try {
  const { images, payload } = await browse(join(data, 'anime-player.db'))
  const candidates = payload.series.filter(s => s.poster)
  const wide = candidates.filter(s => images.get(s.poster).includes('/thumbnails/'))
  const covers = candidates.filter(s => !wide.includes(s))
  const chosen = new Set()
  for (const name of ['Kusuriya no Hitorigoto', 'Sousou no Frieren']) {
    const item = covers.find(s => s.series === name)
    if (item) chosen.add(item)
  }
  for (const item of [...wide.slice(0, 4), ...covers.slice(0, 18)]) chosen.add(item)
  for (const item of chosen) {
    const image = await readPoster(images.get(item.poster), item.poster)
    if (!image) continue
    const id = 'sample-' + art.size
    art.set(id, image)
    examples.push({ series: item.series, poster: id, wide: wide.includes(item) })
  }
} catch (error) {
  console.warn('Using built-in preview data without desktop artwork:', error.code)
}

let bundle
function compile() {
  return build({
    root, configFile: false, publicDir: false, base: './', logLevel: 'error',
    esbuild: { jsx: 'automatic' },
    build: { write: false, rollupOptions: { input: [join(root,'index.html'), join(root,'review.html')] } },
  }).then(({output}) => new Map(output.map(asset => ['/' + asset.fileName,
    asset.type === 'chunk' ? asset.code : asset.source])))
}
for (const dir of [root, join(root,'../ui'), join(root,'../../src/assets')]) {
  watch(dir, () => { bundle = undefined })
}
bundle = compile()
await bundle
createServer(async (req,res) => {
  const local = ['127.0.0.1','localhost'].map(name => name + ':' + port)
  // A local page viewer may embed localhost from 127.0.0.1. CSP checks all ancestors,
  // including the outer window when the device picker embeds the app itself.
  const navigation = ['document','iframe'].includes(req.headers['sec-fetch-dest'])
  if (!local.includes(req.headers.host) || (req.headers['sec-fetch-site'] === 'cross-site' && !navigation))
    return res.writeHead(403).end()
  if (!['GET','HEAD'].includes(req.method)) return res.writeHead(405).end()
  const send = (type, body) => res.writeHead(200, {
    'Content-Type': type, 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'self' http://127.0.0.1:4747 http://localhost:4747; base-uri 'none'"
  }).end(body)
  try {
    const path = new URL(req.url,'http://127.0.0.1').pathname
    if (path === '/examples') return send('application/json', JSON.stringify(examples))
    const sample = /^\/(?:pc-poster|poster|cover)\/(sample-\d+)$/.exec(path)
    const image = sample && art.get(sample[1])
    if (image) return send(image.mime, image.bytes)
    const assets = await (bundle ??= compile())
    const file = path === '/' ? '/index.html' : path === '/review' ? '/review.html' : path
    if (!assets.has(file)) return res.writeHead(404).end()
    return send(file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.css') ? 'text/css' : 'text/javascript', assets.get(file))
  } catch (error) {
    console.error(error)
    res.writeHead(500).end('Preview build failed. See the server log.')
  }
}).listen(port,'127.0.0.1',() => console.log('Android preview http://127.0.0.1:' + port + '/review · ' + art.size + ' cached images'))
