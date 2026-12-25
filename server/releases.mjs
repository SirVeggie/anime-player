import { createHash, randomBytes, verify } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './state.mjs'

export const MAX_SIZE = 128 * 1024 * 1024
export const folder = dir => join(dir, 'android')

export function latest(dir) {
  try { return JSON.parse(readFileSync(join(folder(dir), 'latest.json'), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function checkRelease(dir, release) {
  const {version, code, size, sha256} = release
  if (typeof version !== 'string' || !/^[0-9.]{1,32}$/.test(version) || !Number.isSafeInteger(code) || code < 1 ||
    !Number.isSafeInteger(size) || size < 4 || size > MAX_SIZE || !/^[0-9a-f]{64}$/.test(sha256)) throw Error('Invalid release')
  const old = latest(dir)
  if (old && old.code >= code) throw Error(`Code ${code} is not higher than ${old.code}`)
  return {version, code, size, sha256}
}

/** The bytes in [text] when the publish key signed them. That key can publish releases and nothing else. */
export function signed(dir, prefix, text, signature) {
  let key
  try { key = readFileSync(join(dir, 'publish.pub')) } catch { return null }
  if (!text || !signature || signature.length > 200) return null
  const data = Buffer.from(text, 'base64url')
  // The prefix keeps signatures made for anything else from counting here.
  return verify(null, Buffer.concat([Buffer.from(prefix), data]), key, Buffer.from(signature, 'base64url')) ? data : null
}

export function signedRelease(dir, header, signature) {
  if (header?.length > 1024) return null
  const data = signed(dir, 'kinokoi release\n', header, signature)
  return data && JSON.parse(data)
}

/** Stores the APK from [source] and makes it the latest. Nothing changes unless it matches the release exactly. */
export async function publish(dir, wanted, source) {
  const release = checkRelease(dir, wanted)
  mkdirSync(folder(dir), {recursive: true})
  const temporary = join(folder(dir), 'upload-' + randomBytes(8).toString('hex') + '.tmp')
  const digest = createHash('sha256')
  let size = 0
  let start = Buffer.alloc(0)
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      for await (const part of source) {
        size += part.length
        if (size > release.size) throw Error('The file is larger than announced')
        if (start.length < 4) start = Buffer.concat([start, part.subarray(0, 4)])
        digest.update(part)
        await file.writeFile(part)
      }
      await file.sync()
    } finally { await file.close() }
    if (size !== release.size || digest.digest('hex') !== release.sha256) throw Error('The file does not match')
    if (start.readUInt32BE(0) !== 0x504b0304) throw Error('Not an APK')
    // Another publish may have finished in the meantime.
    checkRelease(dir, release)
    const old = latest(dir)
    renameSync(temporary, join(folder(dir), release.code + '.apk'))
    const handle = openSync(folder(dir), 'r')
    try { fsyncSync(handle) } finally { closeSync(handle) }
    writeAtomic(join(folder(dir), 'latest.json'), JSON.stringify(release))
    // Keep the previous one for requests that already read the old manifest.
    for (const name of readdirSync(folder(dir))) {
      if (/^\d+\.apk$/.test(name) && ![release.code, old?.code].includes(parseInt(name))) rmSync(join(folder(dir), name))
    }
    return release
  } finally { rmSync(temporary, {force: true}) }
}
