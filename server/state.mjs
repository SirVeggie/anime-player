import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'

let cached = {}

/** {invites: {digest: {label, created}}, hosts: {id: {label, key, created, seen?}}, admin?: {password, sessions: {digest: expiry}}}.
 * Only digests of secrets are stored. */
export function readState(dir) {
  const path = join(dir, 'state.json')
  const info = statSync(path, {throwIfNoEntry: false})
  if (!info) return {invites: {}, hosts: {}}
  const tag = [path, info.ino, info.mtimeMs, info.size].join()
  if (cached.tag !== tag) cached = {tag, state: JSON.parse(readFileSync(path, 'utf8'))}
  return cached.state
}

export function writeAtomic(path, data) {
  const temporary = path + '.' + process.pid + '.tmp'
  const file = openSync(temporary, 'w', 0o600)
  try {
    writeSync(file, data)
    fsyncSync(file)
  } finally { closeSync(file) }
  renameSync(temporary, path)
}

/** The CLI and the server both write, so a lock directory keeps their changes apart. */
export function changeState(dir, change) {
  const lock = join(dir, 'state.lock')
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const info = statSync(lock, {throwIfNoEntry: false})
      // Left behind by a crash. No change takes this long.
      if (info && Date.now() - info.mtimeMs > 10_000) rmSync(lock, {recursive: true, force: true})
      else if (i > 100) throw Error('State is busy')
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  try {
    const state = structuredClone(readState(dir))
    const result = change(state)
    if (result !== false) writeAtomic(join(dir, 'state.json'), JSON.stringify(state, null, 1))
    return result
  } finally { rmSync(lock, {recursive: true, force: true}) }
}
