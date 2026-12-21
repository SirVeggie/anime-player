import { artwork, readPoster } from './pc-art.mjs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, sep } from 'node:path'

const digest = data => createHash('sha256').update(data).digest('hex')
const video = /\.(mkv|mp4|m4v|avi|webm|mov|wmv|flv|ts|m2ts|ogm|mpg|mpeg)$/i
const query = `SELECT e.id,e.path,r.path root,a.title series,e.episode_number number,
  e.watched,e.position_seconds position,e.duration_seconds duration
  FROM episodes e JOIN anime a ON a.id=e.anime_id JOIN root_folders r ON r.id=e.root_folder_id
  WHERE e.missing=0 AND e.pending_delete=0 AND a.pending_delete=0`

function rows(database, id) {
  const db = new DatabaseSync(database, {readOnly: true, timeout: 1500})
  try {
    return id ? db.prepare(query + ' AND e.id=?').all(id)
      : db.prepare(query + ' ORDER BY a.title COLLATE NOCASE,e.episode_number,e.file_name').all()
  } finally { db.close() }
}

function inside(root, file) {
  const name = relative(root, file)
  return name && !isAbsolute(name) && !name.startsWith('..' + sep) && name !== '..'
}

function entry(row, info) {
  if (!info.isFile() || !info.size || !video.test(row.path) || !inside(row.root, row.path)) return null
  const version = digest(JSON.stringify([row.path, info.dev, info.ino, info.size, info.mtimeMs]))
  return {id: row.id + '-' + version, series: row.series, name: basename(row.path), number: row.number, size: info.size,
    ...(row.watched ? {watched:true} : row.position >= 60 ? {position:row.position,duration:row.duration} : {})}
}

export async function catalog(database, first = new Map()) {
  const files = rows(database)
  const result = []
  const roots = new Map()
  for (const {root} of files) {
    if (!roots.has(root)) roots.set(root, await realpath(root).catch(() => null))
  }
  for (let i=0; i<files.length; i+=32) {
    const group = await Promise.all(files.slice(i,i+32).map(async row => {
      const root = roots.get(row.root)
      if (!root) return null
      try {
        const path = await realpath(row.path)
        if (inside(root, path) && video.test(path)) return entry(row, await stat(path))
      } catch { /* Missing or unmounted since the last scan. */ }
      return null
    }))
    group.forEach((item, index) => {
      if (!item) return
      result.push(item)
      if (!first.has(item.series)) first.set(item.series, files[i+index].path)
    })
  }
  return result
}

export async function chunk(database, id, offset) {
  const [row] = rows(database, Number(id.split('-')[0]))
  if (!row || !video.test(row.path)) return null
  const root = await realpath(row.root)
  const file = await open(row.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    // Check the opened file, including symlinks in parent directories.
    const path = await realpath('/proc/self/fd/' + file.fd)
    if (!inside(root, path) || !video.test(path)) return null
    const info = await file.stat()
    if (entry(row, info)?.id !== id || !Number.isSafeInteger(offset) || offset < 0 || offset >= info.size) return null
    const buffer = Buffer.alloc(Math.min(8 * 1024 * 1024, info.size - offset))
    let used = 0
    while (used < buffer.length) {
      const {bytesRead} = await file.read(buffer, used, buffer.length - used, offset + used)
      if (!bytesRead) return null
      used += bytesRead
    }
    if (entry(row, await file.stat())?.id !== id) return null
    return {buffer, sha: digest(buffer)}
  } finally { await file.close() }
}

export async function browse(database) {
  const first = new Map()
  const files = await catalog(database, first)
  const db = new DatabaseSync(database, {readOnly: true, timeout: 1500})
  let categories, titles
  try {
    categories = db.prepare('SELECT name FROM categories ORDER BY sort_order,id').all().map(row => row.name)
    titles = db.prepare(`SELECT a.title series,a.tracker_offset offset,c.name category,a.anilist_cover_path cover,
      a.custom_thumbnail_path custom FROM anime a JOIN categories c ON a.category_id=c.id
      WHERE a.pending_delete=0`).all()
  } finally { db.close() }
  const series = titles.filter(row => first.has(row.series)).map(row => ({...row,path:first.get(row.series)}))
  const {images, posters} = await artwork(database, series)
  const metadata = series.map(({series,category,offset}) => ({series,category,offset,poster:posters.get(series)}))
  return {images, payload:{categories, series:metadata, files}}
}

export function libraryHandler(database, allowed) {
  let pending, refreshing
  let images = new Map()
  return async (req, res) => {
    if (req.method !== 'GET' || !allowed.includes(req.socket.remoteAddress)) return res.writeHead(403).end()
    res.setHeader('Cache-Control','no-store')
    try {
      if (req.url === '/pc/browse') {
        refreshing ??= browse(database).finally(() => { refreshing = undefined })
        const result = await refreshing
        images = result.images
        const data = Buffer.from(JSON.stringify(result.payload))
        return res.writeHead(200, {'Content-Type':'application/json','Content-Length':data.length}).end(data)
      }
      const art = /^\/pc\/poster\/([a-f0-9]{64})$/.exec(req.url)
      if (art && images.has(art[1])) {
        const image = await readPoster(images.get(art[1]), art[1])
        if (!image) return res.writeHead(404).end()
        return res.writeHead(200, {'Content-Type':image.mime,'Content-Length':image.bytes.length}).end(image.bytes)
      }
      if (req.url === '/pc/library') {
        pending ??= catalog(database).finally(() => { pending = undefined })
        const data = Buffer.from(JSON.stringify(await pending))
        return res.writeHead(200, {'Content-Type':'application/json','Content-Length':data.length}).end(data)
      }
      const match = /^\/pc\/episode\/([1-9]\d{0,14}-[a-f0-9]{64})\/(\d{1,16})$/.exec(req.url)
      if (!match) return res.writeHead(404).end()
      const part = await chunk(database, match[1], Number(match[2]))
      if (!part) return res.writeHead(409).end()
      res.writeHead(200, {'Content-Type':'application/octet-stream','Content-Length':part.buffer.length,
        'X-Chunk-SHA256':part.sha}).end(part.buffer)
    } catch (error) {
      console.error(new Date().toISOString(), 'Library request failed', error.code, error.errcode, error.errstr)
      res.writeHead(503).end()
    }
  }
}
