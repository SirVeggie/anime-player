// Signs a release APK and uploads it to the public server. Run it through publish.sh.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const path = '.android.local/updates/publish.key'
if (process.argv[2] === 'key') {
  if (!existsSync(path)) writeFileSync(path, generateKeyPairSync('ed25519').privateKey.export({format: 'pem', type: 'pkcs8'}), {mode: 0o600, flag: 'wx'})
  // Only the public half, for the server's "publisher" command.
  console.log(createPublicKey(readFileSync(path)).export({format: 'der', type: 'spki'}).toString('base64url'))
  process.exit()
}

const site = /^kinokoi\.site=(https:\/\/\S+)$/m.exec(readFileSync('android/gradle.properties', 'utf8'))[1]
const apk = process.argv[2]
const data = readFileSync(apk)
const {applicationId, elements: [{versionName: version, versionCode: code}]} = JSON.parse(readFileSync(join(dirname(apk), 'output-metadata.json')))
if (applicationId !== 'dev.anime.player') throw Error('Not the Kinokoi APK')
const release = {version, code, size: data.length, sha256: createHash('sha256').update(data).digest('hex')}

const published = async () => {
  const response = await fetch(site + '/android/latest.json', {redirect: 'error'})
  if (response.status === 404) return null
  if (!response.ok) throw Error('The server returned ' + response.status)
  return response.json()
}
const old = await published()
if (old?.code >= code) throw Error(`Raise versionCode and versionName first. ${old.version} (${old.code}) is already published.`)
if (process.argv[3] === '--check') process.exit()

const header = Buffer.from(JSON.stringify(release))
const signature = sign(null, Buffer.concat([Buffer.from('kinokoi release\n'), header]), createPrivateKey(readFileSync(path)))
const response = await fetch(site + '/android/latest.apk', {method: 'PUT', body: data, redirect: 'error',
  headers: {'X-Release': header.toString('base64url'), 'X-Signature': signature.toString('base64url')}})
if (!response.ok) throw Error(`The server refused the release: ${response.status} ${await response.text()}`)

// Read it back the way phones do.
if (JSON.stringify(await published()) !== JSON.stringify(release)) throw Error('The server lists another release')
const copy = Buffer.from(await (await fetch(site + '/android/latest.apk')).arrayBuffer())
if (createHash('sha256').update(copy).digest('hex') !== release.sha256) throw Error('The published file differs')
console.log(`Published ${version} (${code}) at ${site}`, release.sha256)
