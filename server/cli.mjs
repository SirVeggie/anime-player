#!/usr/bin/env node
// Run as the service's user, so the server can read what this writes.
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changeState, readState, writeAtomic } from './state.mjs'

const dir = process.env.KINOKOI_STATE ?? '/var/lib/kinokoi'
const [command, ...args] = process.argv.slice(2)
const digest = data => createHash('sha256').update(data).digest('hex')

function publish(apk, version, codeText) {
  const code = Number(codeText)
  if (!/^[0-9.]{1,32}$/.test(version ?? '') || !Number.isSafeInteger(code) || code < 1) throw Error('Usage: publish <apk> <version> <code>')
  const data = readFileSync(apk)
  if (data.length < 4 || data.readUInt32BE(0) !== 0x504b0304) throw Error('Not an APK')
  const folder = join(dir, 'android')
  mkdirSync(folder, {recursive: true})
  const manifest = join(folder, 'latest.json')
  let old
  try { old = JSON.parse(readFileSync(manifest, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (old && old.code >= code) throw Error(`Code ${code} is not higher than ${old.code}`)
  const target = join(folder, code + '.apk')
  writeFileSync(target + '.tmp', data)
  const file = openSync(target + '.tmp', 'r+')
  try { fsyncSync(file) } finally { closeSync(file) }
  renameSync(target + '.tmp', target)
  writeAtomic(manifest, JSON.stringify({version, code, size: data.length, sha256: digest(data)}))
  // Keep the previous one for requests that already read the old manifest.
  for (const name of readdirSync(folder)) {
    if (/^\d+\.apk$/.test(name) && ![code, old?.code].includes(parseInt(name))) rmSync(join(folder, name))
  }
  console.log(`Published ${version} (${code}), ${data.length} bytes, sha256 ${digest(data)}`)
}

try {
  if (command === 'invite' && args[0]) {
    // 120 random bits, without letters that look like digits.
    const letters = 'abcdefghijkmnpqrstuvwxyz23456789'
    const code = [...randomBytes(24)].map(b => letters[b & 31]).join('').match(/.{6}/g).join('-')
    changeState(dir, state => { state.invites[digest(code)] = {label: args[0].slice(0, 60), created: new Date().toISOString()} })
    console.log(code)
  } else if (command === 'hosts') {
    const {hosts, invites} = readState(dir)
    for (const [id, host] of Object.entries(hosts)) console.log(id, host.created, host.label)
    console.log(`${Object.keys(invites).length} unused invites`)
  } else if (command === 'revoke' && args[0]) {
    if (!changeState(dir, state => Object.hasOwn(state.hosts, args[0]) && delete state.hosts[args[0]])) throw Error('Unknown host')
    console.log('Revoked. Its connection ends within half a minute.')
  } else if (command === 'publish') publish(...args)
  else throw Error('Usage: invite <label> | hosts | revoke <id> | publish <apk> <version> <code>')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
