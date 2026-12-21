import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

async function thumbnailNames(paths) {
  if (!paths.length) return new Map()
  const child = spawn('.android.local/updates/thumbnail-keys', [], {stdio:['pipe','pipe','ignore']})
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.stdin.on('error', () => {})
  const finished = new Promise(resolve => {
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })
  child.stdin.end(paths.join('\0') + '\0')
  if (!await finished) return new Map()
  const names = output.split('\n')
  return new Map(paths.map((path,i) => [path, names[i]]))
}

const maxSize = 4 * 1024 * 1024
function key(path, info) {
  return createHash('sha256').update(JSON.stringify([path,info.size,info.mtimeMs])).digest('hex')
}

// Only hand out opaque references to regular images in desktop-managed caches.
export async function artwork(database, series) {
  const root = dirname(database)
  const paths = series.flatMap(row => [row.custom, row.path]).filter(Boolean)
  const names = await thumbnailNames(paths)
  const images = new Map()
  const posters = new Map()
  await Promise.all(series.map(async row => {
    const thumb = source => {
      const file = names.get(source)
      return /^[a-f0-9]{16}-184\.jpg$/.test(file) ? join(root,'thumbnails',file) : null
    }
    const cover = /^anilist-covers\/[0-9]+\.(png|jpe?g|webp)$/i.test(row.cover) ? join(root,row.cover) : null
    for (const file of [thumb(row.custom), cover, thumb(row.path)]) {
      if (!file) continue
      const info = await stat(file).catch(() => null)
      if (!info?.isFile() || !info.size || info.size > maxSize) continue
      const id = key(file, info)
      images.set(id, file)
      posters.set(row.series, id)
      break
    }
  }))
  return {images, posters}
}

export async function readPoster(path, id) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxSize || key(path,info) !== id) return null
    const bytes = await handle.readFile()
    const mime = bytes[0] === 255 && bytes[1] === 216 ? 'image/jpeg'
      : bytes.readUInt32BE(0) === 0x89504e47 ? 'image/png'
      : bytes.toString('ascii',8,12) === 'WEBP' ? 'image/webp' : null
    return mime && {bytes,mime}
  } finally { await handle.close() }
}
