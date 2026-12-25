// Desktop releases. A signed manifest names every file by its SHA-256, so files that didn't
// change are neither uploaded nor downloaded again. The apps check the signature themselves.
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './state.mjs'
import { signed } from './releases.mjs'

export const PLATFORMS = ['windows', 'linux']
const MAX_FILE = 512 * 1024 * 1024
const folder = dir => join(dir, 'desktop')
export const filePath = (dir, sha256) => join(folder(dir), 'files', sha256)

function stored(dir, name) {
  try { return JSON.parse(readFileSync(join(folder(dir), name + '.json'), 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
const parsed = record => record && JSON.parse(Buffer.from(record.signed, 'base64url'))
/** Everything a release needs, the website's download included. */
const files = release => release ? [...release.files, ...release.setup ? [release.setup] : []] : []
const number = version => {
  const [, major, minor] = /^v(\d{1,5})\.(\d{1,5})$/.exec(version) ?? []
  return major === undefined ? null : major * 1e5 + +minor
}

/** The release as the apps read it: its content, and the exact bytes that were signed. */
export function latestDesktop(dir, platform) {
  const record = stored(dir, platform)
  return record && {...parsed(record), ...record}
}

function check(release, platform) {
  const {version, notes, files: list} = release
  if (release.schema !== 1 || release.platform !== platform) throw Error('This is a release for something else')
  if (typeof version !== 'string' || number(version) === null) throw Error('Invalid version')
  if (typeof notes !== 'string' || !Array.isArray(list) || !list.length || files(release).length > 32) throw Error('Invalid release')
  for (const {name, sha256, size, url} of files(release)) {
    if (!/^[\w][\w.-]{0,79}$/.test(name) || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 1 || size > MAX_FILE ||
      typeof url !== 'string' || !url.endsWith(`/desktop/files/${sha256}/${name}`)) throw Error('Invalid file ' + name)
  }
}

const present = (dir, {sha256, size}) => {
  try { return statSync(filePath(dir, sha256)).size === size } catch { return false }
}

/**
 * Makes a signed release the latest once all its files are here. Until then it returns the
 * missing ones, which are the only files that [store] takes.
 */
export function announce(dir, platform, body, signature, expected) {
  const text = signed(dir, 'kinokoi desktop\n', body, signature)
  if (!text) return null
  const release = JSON.parse(text)
  check(release, platform)
  const old = stored(dir, platform)
  const record = {signed: text.toString('base64url'), signature}
  const again = old?.signed === record.signed
  if (old && !again && number(parsed(old).version) >= number(release.version)) throw Error(`${release.version} is not newer than ${parsed(old).version}`)
  const missing = files(release).filter(file => !present(dir, file))
  expected.clear()
  for (const file of missing) expected.set(file.sha256, file.size)
  if (missing.length) return {release, missing: [...new Set(missing.map(file => file.sha256))]}
  if (!again) {
    mkdirSync(folder(dir), {recursive: true})
    // Kept for downloads that already read the old manifest.
    if (old) writeAtomic(join(folder(dir), platform + '.old.json'), JSON.stringify(old))
    writeAtomic(join(folder(dir), platform + '.json'), JSON.stringify(record))
    const used = new Set(PLATFORMS.flatMap(name => [name, name + '.old']).flatMap(name => files(parsed(stored(dir, name))).map(file => file.sha256)))
    for (const name of readdirSync(join(folder(dir), 'files'))) if (!used.has(name)) rmSync(join(folder(dir), 'files', name))
  }
  return {release, missing: []}
}

/** Stores one announced file. Nothing stays unless it is exactly that file. */
export async function store(dir, sha256, size, source) {
  mkdirSync(join(folder(dir), 'files'), {recursive: true})
  const temporary = join(folder(dir), 'files', 'upload-' + randomBytes(8).toString('hex') + '.tmp')
  const digest = createHash('sha256')
  let got = 0
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      for await (const part of source) {
        got += part.length
        if (got > size) throw Error('The file is larger than announced')
        digest.update(part)
        await file.writeFile(part)
      }
      await file.sync()
    } finally { await file.close() }
    if (got !== size || digest.digest('hex') !== sha256) throw Error('The file does not match')
    renameSync(temporary, filePath(dir, sha256))
  } finally { rmSync(temporary, {force: true}) }
}

/** The file of a current or previous release, or null. */
export function findFile(dir, sha256, name) {
  for (const platform of PLATFORMS) for (const record of [platform, platform + '.old']) {
    const file = files(parsed(stored(dir, record))).find(file => file.sha256 === sha256 && file.name === name)
    if (file) return file
  }
  return null
}

/** For install.sh, which has no JSON parser: the version, then one file per line. */
export const plain = release => [release.version, ...release.files.map(f => `${f.sha256} ${f.name} ${f.url}`), ''].join('\n')
