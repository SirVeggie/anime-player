// Run from the repository root. Serve only the two private test endpoints.
import { createServer } from 'node:https'
import { readFileSync, createReadStream, statSync } from 'node:fs'
import { isIP } from 'node:net'

const config = name => readFileSync('.android.local/updates/' + name)
const url = new URL(config('url').toString().trim())
if (url.protocol !== 'https:' || !isIP(url.hostname) || !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(url.hostname)) {
  throw Error('Expected a Tailscale IPv4 address')
}
const server = createServer({cert: config('cert.pem'), key: config('key.pem')}, (req, res) => {
  const type = req.url === '/latest.apk' ? 'application/vnd.android.package-archive'
    : req.url === '/latest.json' ? 'application/json' : null
  if (!type || req.method !== 'GET') return res.writeHead(404).end()
  const file = 'releases/android/feed' + req.url
  const stat = statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile()) return res.writeHead(503).end()
  res.writeHead(200, {'Content-Type': type, 'Content-Length': stat.size, 'Cache-Control': 'no-store'})
  const stream = createReadStream(file)
  res.on('close', () => stream.destroy())
  stream.on('error', () => res.destroy()).pipe(res)
})
server.listen(Number(url.port), url.hostname, () => console.log('Private test feed listening at', url.origin))
