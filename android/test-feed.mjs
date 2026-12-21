// Private test builds and private library access on the same Tailscale port.
import { libraryHandler } from "./pc-library.mjs"
import { homedir } from "node:os"
import { join } from "node:path"
import { existsSync } from "node:fs"
import { createServer } from 'node:https'
import { readFileSync, createReadStream, statSync } from 'node:fs'
import { isIP } from 'node:net'

const config = name => readFileSync('.android.local/updates/' + name)
const url = new URL(config('url').toString().trim())
if (url.protocol !== 'https:' || !isIP(url.hostname) || !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(url.hostname)) {
  throw Error('Expected a Tailscale IPv4 address')
}
const data = process.env.ANIME_PLAYER_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "anime-player")
const peers = existsSync(".android.local/updates/peers") ? config("peers").toString().trim().split(/\s+/).filter(ip => isIP(ip) === 4) : []
const managers = existsSync(".android.local/updates/managers") ? config("managers").toString().trim().split(/\s+/) : []
const library = libraryHandler(join(data, "anime-player.db"), peers, undefined, managers)
const server = createServer({cert: config('cert.pem'), key: config('key.pem')}, (req, res) => {
  if (req.url.startsWith("/pc/")) return library(req, res)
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
