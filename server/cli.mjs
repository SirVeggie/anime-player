#!/usr/bin/env node
// Run as the service's user, so the server can read what this writes.
import { createHash, createPublicKey } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { changeState, readState, writeAtomic } from './state.mjs'
import { newInvite, newPassword } from './admin.mjs'
import { publish } from './releases.mjs'

const dir = process.env.KINOKOI_STATE ?? '/var/lib/kinokoi'
const [command, ...args] = process.argv.slice(2)
const digest = data => createHash('sha256').update(data).digest('hex')

async function publishFile(apk, version, codeText) {
  if (!codeText) throw Error('Usage: publish <apk> <version> <code>')
  const data = readFileSync(apk)
  const release = await publish(dir, {version, code: Number(codeText), size: data.length, sha256: digest(data)}, [data])
  console.log(`Published ${release.version} (${release.code}), ${release.size} bytes, sha256 ${release.sha256}`)
}

try {
  if (command === 'invite' && args[0]) {
    const code = newInvite(dir, args[0])
    console.log(code)
  } else if (command === 'admin') {
    console.log(`Password for /admin: ${newPassword(dir)}\nEarlier passwords no longer work, and everyone is signed out.`)
  } else if (command === 'hosts') {
    const {hosts, invites} = readState(dir)
    for (const [id, host] of Object.entries(hosts)) console.log(id, host.created, host.label)
    console.log(`${Object.keys(invites).length} unused invites`)
  } else if (command === 'revoke' && args[0]) {
    if (!changeState(dir, state => Object.hasOwn(state.hosts, args[0]) && delete state.hosts[args[0]])) throw Error('Unknown host')
    console.log('Revoked. Its connection ends within half a minute.')
  } else if (command === 'publish') await publishFile(...args)
  else if (command === 'publisher' && args[0]) {
    // The public half of the key that signs uploads. "none" turns them off.
    const path = join(dir, 'publish.pub')
    if (args[0] === 'none') rmSync(path, {force: true})
    else writeAtomic(path, createPublicKey({key: Buffer.from(args[0], 'base64url'), format: 'der', type: 'spki'}).export({format: 'pem', type: 'spki'}))
    console.log(args[0] === 'none' ? 'Uploads are off.' : 'Uploads signed with this key are accepted.')
  }
  else throw Error('Usage: admin | invite <label> | hosts | revoke <id> | publish <apk> <version> <code> | publisher <key>|none')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
