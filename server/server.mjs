// Relay, releases and install page. The contract is docs/phone-link.md.
import { createServer } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readState, changeState } from './state.mjs'
import { pairPage, invitePage, adminPage } from './page.mjs'
import { landingPage, images } from './landing.mjs'
import { installer } from './install.mjs'
import { admin } from './admin.mjs'
import { folder, latest, publish, signed, signedRelease } from './releases.mjs'
import { announce, filePath, findFile, latestDesktop, plain, store, PLATFORMS } from './desktop.mjs'

const hash = text => createHash('sha256').update(text).digest()
const secret = bytes => randomBytes(bytes).toString('hex')
const LIMITS = {accept: 10_000, ping: 25_000, silence: 60_000, idle: 120_000, ending: 10_000,
  streams: 16, streamsTotal: 512, attempts: 300, registrations: 10, logins: 10,
  uploads: 10, desktopUploads: 80, upload: 15 * 60_000, body: 10_000}
const HEAD = 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: kinokoi-link\r\n\r\n'

export function createKinokoi(dir, options = {}) {
  const limits = {...LIMITS, ...options}
  const controls = new Map()   // host id -> socket
  const waiting = new Map()    // stream id -> {host, take}
  const active = new Map()     // host id -> number of streams, open or waiting
  const running = new Map()    // host id -> phone sockets of open streams
  let total = 0
  let attempts = new Map()
  const reset = setInterval(() => { attempts = new Map() }, 60_000)

  // The local proxy appends the real address last.
  const address = req => (req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() || req.socket.remoteAddress
  function allowed(req, kind, limit) {
    const key = kind + address(req)
    const count = (attempts.get(key) ?? 0) + 1
    attempts.set(key, count)
    return count <= limit
  }

  function authenticate(req) {
    const [, id, key] = /^Bearer ([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(req.headers.authorization ?? '') ?? []
    const known = id && readState(dir).hosts[id]
    return known && timingSafeEqual(Buffer.from(known.key, 'hex'), hash(key)) ? id : null
  }

  function refuse(socket, status) {
    socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    // A client that never closes would keep the socket.
    setTimeout(() => socket.destroy(), 2000).unref()
  }

  function release(host) {
    const left = active.get(host) - 1
    if (left) active.set(host, left)
    else active.delete(host)
    total--
  }

  /** Remembers when a PC was last online. */
  function seen(host) {
    try {
      changeState(dir, ({hosts}) => {
        if (!Object.hasOwn(hosts, host)) return false
        hosts[host].seen = new Date().toISOString()
      })
    } catch (error) { console.error('Cannot save when a PC was online:', error.code ?? error.name) }
  }

  const relay = {
    online: host => controls.has(host),
    /** Ends every connection of a removed PC at once. */
    cut(host) {
      controls.get(host)?.destroy()
      for (const socket of [...running.get(host) ?? []]) socket.destroy()
    },
  }

  function control(socket, head, host) {
    controls.get(host)?.destroy()
    controls.set(host, socket)
    socket.write(HEAD)
    const ping = setInterval(() => {
      // Also ends the connection of a revoked host.
      if (readState(dir).hosts[host]) socket.write('{"type":"ping"}\n')
      else socket.destroy()
    }, limits.ping)
    let heard = Date.now()
    const watch = setInterval(() => { if (Date.now() - heard > limits.silence) socket.destroy() }, limits.silence / 4)
    // Any line counts as a sign of life. An endless one doesn't.
    let size = 0
    const read = data => {
      heard = Date.now()
      const end = data.lastIndexOf(10)
      size = end < 0 ? size + data.length : data.length - end - 1
      if (size > 4096) socket.destroy()
    }
    if (head.length) read(head)
    socket.on('data', read)
    socket.on('end', () => socket.destroy())
    socket.on('close', () => {
      clearInterval(ping)
      clearInterval(watch)
      if (controls.get(host) !== socket) return
      controls.delete(host)
      seen(host)
    })
  }

  function connect(socket, head, host) {
    const target = controls.get(host)
    if (!target) return refuse(socket, 404)
    if ((active.get(host) ?? 0) >= limits.streams || total >= limits.streamsTotal) return refuse(socket, 503)
    active.set(host, (active.get(host) ?? 0) + 1)
    total++
    const id = secret(16)
    const settle = () => {
      clearTimeout(timer)
      waiting.delete(id)
      socket.off('close', gone)
    }
    const gone = () => { settle(); release(host) }
    const timer = setTimeout(() => { gone(); refuse(socket, 404) }, limits.accept)
    socket.on('close', gone)
    waiting.set(id, {host, take(other, otherHead) {
      settle()
      const open = running.get(host) ?? new Set()
      running.set(host, open.add(socket))
      splice(socket, head, other, otherHead, () => {
        open.delete(socket)
        if (!open.size && running.get(host) === open) running.delete(host)
        release(host)
      })
    }})
    target.write(JSON.stringify({type: 'open', stream: id}) + '\n')
  }

  function splice(a, aHead, b, bHead, done) {
    let open = 2
    let idle = limits.idle
    const closed = () => {
      a.destroy()
      b.destroy()
      if (--open === 0) done()
    }
    const touch = () => { a.setTimeout(idle); b.setTimeout(idle) }
    for (const [from, to, head] of [[a, b, aHead], [b, a, bHead]]) {
      from.write(HEAD)
      if (head.length) from.unshift(head)
      from.on('timeout', () => from.destroy())
      from.on('close', closed)
      from.on('data', touch)
      // Once one side is done, the other only gets time to finish.
      from.on('end', () => { idle = Math.min(idle, limits.ending); touch() })
      // pipe() applies backpressure, and ends the other side after everything is written.
      from.pipe(to)
    }
    touch()
  }

  /** The JSON of a small request. Undefined when it is unreadable, null after answering that it is too large. */
  async function read(req, res, limit = 1024) {
    let body = ''
    const timer = setTimeout(() => req.destroy(), limits.body)
    res.on('close', () => clearTimeout(timer))
    for await (const part of req) {
      body += part
      if (body.length > limit) {
        res.writeHead(413, {Connection: 'close'}).end()
        return null
      }
    }
    try { return JSON.parse(body) ?? undefined } catch { return undefined }
  }

  async function register(req, res) {
    if (!allowed(req, 'register ', limits.registrations)) return res.writeHead(429).end()
    const body = await read(req, res)
    if (body === null) return
    const invite = body?.invite
    if (typeof invite !== 'string') return res.writeHead(400).end()
    const wanted = hash(invite.trim()).toString('hex')
    const hostId = secret(16), hostKey = secret(32)
    const ok = changeState(dir, state => {
      const found = state.invites[wanted]
      if (!found) return false
      delete state.invites[wanted]
      state.hosts[hostId] = {label: found.label, key: hash(hostKey).toString('hex'), created: new Date().toISOString()}
      return true
    })
    if (!ok) return res.writeHead(403).end()
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({hostId, hostKey}))
  }

  async function manage(req, res, action) {
    const body = await read(req, res)
    if (body === null) return
    const [status, data, headers] = await admin(dir, req, action, body, () => allowed(req, 'login ', limits.logins), relay)
    res.writeHead(status, {...headers, 'Content-Type': 'application/json'}).end(JSON.stringify(data ?? {}))
  }

  let uploading = false
  async function upload(req, res) {
    if (!allowed(req, 'upload ', limits.uploads)) return res.writeHead(429, {Connection: 'close'}).end()
    let release
    try { release = signedRelease(dir, req.headers['x-release'], req.headers['x-signature']) } catch { /* Refused below. */ }
    if (!release) return res.writeHead(403, {Connection: 'close'}).end()
    if (uploading) return res.writeHead(423, {Connection: 'close'}).end()
    uploading = true
    const timer = setTimeout(() => req.destroy(), limits.upload)
    try {
      await publish(dir, release, req)
      console.log(`Published ${release.version} (${release.code})`)
      res.writeHead(200).end('Published\n')
    } catch (error) {
      console.error('Upload refused:', error.message)
      if (!res.destroyed) res.writeHead(409, {Connection: 'close'}).end(error.message + '\n')
    } finally {
      clearTimeout(timer)
      uploading = false
    }
  }

  const missingFiles = new Map(PLATFORMS.map(platform => [platform, new Map()]))
  async function announceDesktop(req, res, platform) {
    if (!allowed(req, 'desktop ', limits.desktopUploads)) return res.writeHead(429, {Connection: 'close'}).end()
    const body = await read(req, res, 64 * 1024)
    if (body === null) return
    try {
      const result = announce(dir, platform, body?.signed, body?.signature, missingFiles.get(platform))
      if (!result) return res.writeHead(403).end()
      if (!result.missing.length) console.log(`Published ${platform} ${result.release.version}`)
      res.writeHead(result.missing.length ? 202 : 200, {'Content-Type': 'application/json'}).end(JSON.stringify({missing: result.missing}))
    } catch (error) {
      console.error('Release refused:', error.message)
      res.writeHead(409).end(error.message + '\n')
    }
  }

  const storing = new Set()
  async function uploadFile(req, res, sha256) {
    const refuseUpload = status => res.writeHead(status, {Connection: 'close'}).end()
    if (!allowed(req, 'desktop ', limits.desktopUploads)) return refuseUpload(429)
    const size = [...missingFiles.values()].map(files => files.get(sha256)).find(Boolean)
    if (!size || !signed(dir, 'kinokoi file\n', Buffer.from(sha256).toString('base64url'), req.headers['x-signature'])) return refuseUpload(403)
    if (storing.has(sha256)) return refuseUpload(423)
    storing.add(sha256)
    const timer = setTimeout(() => req.destroy(), limits.upload)
    try {
      await store(dir, sha256, size, req)
      for (const files of missingFiles.values()) files.delete(sha256)
      res.writeHead(200).end('Stored\n')
    } catch (error) {
      console.error('Upload refused:', error.message)
      if (!res.destroyed) res.writeHead(409, {Connection: 'close'}).end(error.message + '\n')
    } finally {
      clearTimeout(timer)
      storing.delete(sha256)
    }
  }

  async function download(req, res, path, size, name, type = 'application/octet-stream') {
    const file = await open(path).catch(() => null)
    if (!file) return res.writeHead(404).end()
    res.writeHead(200, {'Content-Type': type, 'Content-Length': size, 'Content-Disposition': `attachment; filename="${name}"`})
    if (req.method === 'HEAD') { await file.close(); return res.end() }
    const stream = file.createReadStream()
    res.on('close', () => stream.destroy())
    stream.on('error', () => res.destroy()).pipe(res)
  }

  function apk(req, res) {
    const info = latest(dir)
    if (!info) return res.writeHead(404).end()
    // Each version has its own file, so a publish never changes a running download.
    return download(req, res, join(folder(dir), info.code + '.apk'), info.size, `Kinokoi-${info.version}.apk`, 'application/vnd.android.package-archive')
  }

  /** Everything under /desktop/. */
  function desktop(req, res, path) {
    const [, platform, kind] = /^\/desktop\/(windows|linux)\.(json|txt)$/.exec(path) ?? []
    if (platform) {
      const release = latestDesktop(dir, platform)
      if (!release) return res.writeHead(404).end()
      if (kind === 'txt') return res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'}).end(plain(release))
      return res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(release))
    }
    const setup = path === '/desktop/windows/setup' && latestDesktop(dir, 'windows')?.setup
    if (setup) return res.writeHead(302, {Location: `/desktop/files/${setup.sha256}/${setup.name}`}).end()
    const [, sha256, name] = /^\/desktop\/files\/([0-9a-f]{64})\/([\w.-]{1,80})$/.exec(path) ?? []
    const file = sha256 && findFile(dir, sha256, name)
    return file ? download(req, res, filePath(dir, sha256), file.size, name) : res.writeHead(404).end()
  }

  const server = createServer({maxHeaderSize: 8192, requestTimeout: limits.upload, headersTimeout: 10_000, keepAliveTimeout: 5000}, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    try {
      const path = req.url.split('?')[0]
      if (req.method === 'POST' && path === '/link/v1/hosts') return await register(req, res)
      if (req.method === 'POST' && path.startsWith('/admin/')) return await manage(req, res, path.slice(7))
      if (req.method === 'PUT' && path === '/android/latest.apk') return await upload(req, res)
      const [, announced] = req.method === 'PUT' && /^\/desktop\/(windows|linux)\.json$/.exec(path) || []
      if (announced) return await announceDesktop(req, res, announced)
      const [, uploaded] = req.method === 'PUT' && /^\/desktop\/files\/([0-9a-f]{64})$/.exec(path) || []
      if (uploaded) return await uploadFile(req, res, uploaded)
      if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
      const html = path === '/' ? landingPage({android: latest(dir), windows: latestDesktop(dir, 'windows'), linux: latestDesktop(dir, 'linux')})
        : path === '/pair' ? pairPage(latest(dir)) : path === '/invite' ? invitePage() : path === '/admin' ? adminPage() : null
      if (html) {
        return res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': html.csp,
          'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY'}).end(html.text)
      }
      if (path === '/android/latest.json') {
        const info = latest(dir)
        return info ? res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(info)) : res.writeHead(404).end()
      }
      if (path === '/android/latest.apk') return await apk(req, res)
      if (path.startsWith('/desktop/')) return await desktop(req, res, path)
      if (path === '/install.sh') return res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'}).end(installer)
      const image = path.startsWith('/art/') && images.get(path.slice(5))
      if (image) return res.writeHead(200, {'Content-Type': 'image/webp', 'Content-Length': image.length, 'Cache-Control': 'public, max-age=86400'}).end(image)
      if (path === '/robots.txt') return res.writeHead(200, {'Content-Type': 'text/plain'}).end('User-agent: *\nDisallow: /\n')
      res.writeHead(404).end()
    } catch (error) {
      console.error('Request failed:', error.code ?? error.name)
      if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    }
  })

  const sockets = new Set()
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    socket.setTimeout(0)
    socket.setNoDelay(true)
    try {
      if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'kinokoi-link') return refuse(socket, 400)
      if (!allowed(req, 'link ', limits.attempts)) return refuse(socket, 429)
      const [, kind, id] = /^\/link\/v1\/(control|connect|accept)(?:\/([0-9a-f]{32}))?$/.exec(req.url) ?? []
      if (kind === 'connect' && id) return connect(socket, head, id)
      if (!(kind === 'control' && !id) && !(kind === 'accept' && id)) return refuse(socket, 404)
      const host = authenticate(req)
      if (!host) return refuse(socket, 401)
      if (kind === 'control') return control(socket, head, host)
      const stream = waiting.get(id)
      if (stream?.host !== host) return refuse(socket, 404)
      stream.take(socket, head)
    } catch (error) {
      console.error('Upgrade failed:', error.code ?? error.name)
      socket.destroy()
    }
  })
  server.on('close', () => clearInterval(reset))
  server.stop = () => {
    for (const socket of sockets) socket.destroy()
    return new Promise(done => server.close(done))
  }
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.env.KINOKOI_STATE ?? process.env.STATE_DIRECTORY
  if (!dir) throw Error('Set KINOKOI_STATE')
  const server = createKinokoi(dir)
  const port = Number(process.env.PORT ?? 47640), host = process.env.HOST ?? '127.0.0.1'
  server.listen(port, host, () => console.log(`Kinokoi server on ${host}:${port}`))
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.stop().then(() => process.exit(0)))
}
