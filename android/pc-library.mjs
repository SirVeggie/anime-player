import { artwork, readPoster } from './pc-art.mjs'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { constants, realpathSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'

const digest = data => createHash('sha256').update(data).digest('hex')
const video = /\.(mkv|mp4|m4v|avi|webm|mov|wmv|flv|ts|m2ts|ogm|mpg|mpeg)$/i
const query = `SELECT a.id animeId,e.id,e.path,r.path root,a.title series,e.episode_number number,
  e.watched,e.position_seconds position,e.duration_seconds duration,strftime('%s',e.last_watched_at) played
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
    ...(row.duration > 0 ? {duration:row.duration} : {}),
    ...(row.watched ? {watched:true} : row.position >= 60 ? {position:row.position} : {}),
    ...(row.played && (row.watched || row.position >= 60) ? {played:Number(row.played) * 1000} : {})}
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

// Names this library in portable series ids. See docs/portable-format.md.
export function libraryId(database) {
  const file = join(dirname(database), 'library-id')
  try { writeFileSync(file, randomUUID() + '\n', {flag:'wx'}) } catch (error) { if (error.code !== 'EEXIST') throw error }
  const id = readFileSync(file, 'utf8').trim()
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid library-id')
  return id
}

export async function browse(database) {
  const first = new Map()
  const files = await catalog(database, first)
  const db = new DatabaseSync(database, {readOnly: true, timeout: 1500})
  let categories, titles
  try {
    categories = db.prepare('SELECT name FROM categories ORDER BY sort_order,id').all().map(row => row.name)
    titles = db.prepare(`SELECT a.id animeId,a.anilist_id anilist,a.title series,a.tracker_offset offset,c.name category,a.anilist_cover_path cover,
      a.custom_thumbnail_path custom FROM anime a JOIN categories c ON a.category_id=c.id
      WHERE a.pending_delete=0`).all()
  } finally { db.close() }
  const series = titles.filter(row => first.has(row.series)).map(row => ({...row,path:first.get(row.series)}))
  const {images, posters} = await artwork(database, series)
  const library = libraryId(database)
  const metadata = series.map(({animeId,anilist,series,category,offset}) =>
    ({id:library+':'+animeId,anilist:anilist ?? undefined,series,category,offset,poster:posters.get(series)}))
  const ids = new Map(metadata.map(s => [s.series,s.id]))
  const segments = new Map()
  const results = new DatabaseSync(database, {readOnly:true, timeout:1500})
  try {
    for (const row of results.prepare(`SELECT episode_id,kind,start_sec start,end_sec end FROM episode_op_ed_segments
      WHERE status='matched' AND start_sec>=0 AND end_sec>start_sec AND kind IN ('op','ed')`).all()) {
      if (!segments.has(row.episode_id)) segments.set(row.episode_id, [])
      segments.get(row.episode_id).push({kind:row.kind, start:row.start, end:row.end})
    }
  } finally { results.close() }
  // Two files may share a number, such as an OVA. Their names then tell the episodes apart.
  const numbered = file => file.series + '\0' + file.number
  const counts = new Map()
  for (const file of files) counts.set(numbered(file), (counts.get(numbered(file)) ?? 0) + 1)
  for (const file of files) {
    file.seriesId = ids.get(file.series)
    file.episodeId = file.seriesId + '#' + (file.number != null && counts.get(numbered(file)) === 1 ? file.number
      : '~' + file.name.replace(/\.[^.]*$/, ''))
  }
  for (const file of files) file.segments = segments.get(Number(file.id.split('-')[0]))
  return {images, payload:{categories, series:metadata, files}}
}

function runDetector(database, animeId, update) {
  return new Promise((resolve, reject) => {
    const child = spawn('.android.local/updates/detector', [String(animeId)], {
      env: {...process.env, ANIME_PLAYER_DATA_DIR: dirname(database)}, stdio:['ignore','pipe','ignore']
    })
    child.stdout.on('data', data => {
      const line = data.toString().trim().split('\n').at(-1)
      if (/^(Fingerprinting \d+\/\d+|Detect OP\/ED( \([12]\/2\))?)$/.test(line)) update(line)
    })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error('Detector exit ' + code)))
  })
}

// The device confirms this exact set of versioned videos. No folder or sidecar is trashed.
function seriesFiles(db, anchor) {
  const row = db.prepare(query + ' AND e.id=?').get(Number(anchor.split('-')[0]))
  if (!row) return null
  const files = db.prepare(query + ' AND a.id=? ORDER BY e.id').all(row.animeId)
  for (const f of files) {
    const file = realpathSync(f.path)
    if (!inside(realpathSync(f.root),file) || !video.test(file)) return null
    f.version = entry(f,lstatSync(f.path))?.id
    if (!f.version) return null
  }
  if (!files.some(f => f.version === anchor)) return null
  const token = digest(JSON.stringify([row.animeId,row.series,files.map(f=>f.version)]))
  return {files, id:row.animeId, review:{title:row.series,count:files.length,token}}
}

function trashVideo(path) {
  execFileSync('/usr/bin/gio',['trash','--',path],{timeout:10000,stdio:'ignore'})
}

function json(res,value) {
  const data = Buffer.from(JSON.stringify(value))
  return res.writeHead(200, {'Content-Type':'application/json','Content-Length':data.length}).end(data)
}

export function libraryHandler(database, allowed, detect = runDetector, managers = [], trash = trashVideo) {
  const jobs = new Map()
  let running
  let pending, refreshing
  let images = new Map()
  return async (req, res) => {
    if (!allowed.includes(req.socket.remoteAddress)) return res.writeHead(403).end()
    res.setHeader('Cache-Control','no-store')
    try {
      const manage = managers.includes(req.socket.remoteAddress) && !req.headers.origin
      const removal = /^\/pc\/removal\/([1-9]\d{0,14}-[a-f0-9]{64})$/.exec(req.url)
      if (removal) {
        const commit = req.method === 'POST' && req.headers['x-anime-action'] === 'trash'
        if (!manage || (!commit && req.method !== 'GET')) return res.writeHead(403).end()
        const db = new DatabaseSync(database, {readOnly:!commit,timeout:1500})
        try {
          if (commit) db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
          const target = seriesFiles(db,removal[1])
          if (!target) return res.writeHead(409).end()
          if (!commit) return json(res,target.review)
          if (target.review.token !== req.headers['x-confirm-series']) return res.writeHead(409).end()
          if (running === target.id) return res.writeHead(423).end()
          const remove = db.prepare('DELETE FROM episodes WHERE id=? AND path=?')
          let moved = 0
          for (const f of target.files) {
            try {
              if (entry(f,lstatSync(f.path))?.id !== f.version) break
              trash(f.path)
            } catch { break }
            remove.run(f.id,f.path)
            moved++
          }
          db.prepare('DELETE FROM anime WHERE id=? AND NOT EXISTS (SELECT 1 FROM episodes WHERE anime_id=?)')
            .run(target.id,target.id)
          db.exec('COMMIT')
          return json(res,{moved,count:target.files.length})
        } finally { db.close() }
      }
      const job = /^\/pc\/op-ed\/([1-9]\d{0,14}-[a-f0-9]{64})$/.exec(req.url)
      if (job && (req.method === 'GET' || (req.method === 'POST' && req.headers['x-anime-action'] === 'detect' && manage))) {
        const [row] = rows(database, Number(job[1].split('-')[0]))
        const info = row && await stat(row.path).catch(() => null)
        if (!info || entry(row, info)?.id !== job[1])
          return res.writeHead(409).end()
        const id = row.animeId
        if (req.method === 'POST' && running !== id) {
          if (running) return res.writeHead(423).end()
          const files = rows(database).filter(f => f.animeId === id)
          if (files.length < 2) return res.writeHead(422).end()
          running = id
          const status = {state:'running', message:'Starting detection'}
          jobs.set(id, status)
          detect(database,id,message => { status.message = message }).then(() => {
            jobs.set(id,{state:'done',message:'Detection finished'})
          }).catch(() => {
            jobs.set(id,{state:'failed',message:'Detection failed. Check PC files and audio tools.'})
          }).finally(() => { running = undefined })
        }
        return json(res,jobs.get(id) ?? {state:'idle',message:'No active job'})
      }
      if (req.method !== 'GET') return res.writeHead(403).end()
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
