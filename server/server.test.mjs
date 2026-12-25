import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createKinokoi } from './server.mjs'

const wait = ms => new Promise(done => setTimeout(done, ms))
const sha = data => createHash('sha256').update(data).digest('hex')
const command = join(import.meta.dirname, 'cli.mjs')

async function setup(t, limits) {
  const dir = mkdtempSync(join(tmpdir(), 'kinokoi-'))
  const server = createKinokoi(dir, limits)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { await server.stop(); rmSync(dir, {recursive: true}) })
  const {port} = server.address()
  const env = {...process.env, KINOKOI_STATE: dir}
  const cli = (...args) => execFileSync(process.execPath, [command, ...args], {env, encoding: 'utf8', stdio: 'pipe'}).trim()
  const url = `http://127.0.0.1:${port}`
  const register = invite => fetch(url + '/link/v1/hosts', {method: 'POST', body: JSON.stringify({invite})})
  const host = async () => {
    const {hostId, hostKey} = await (await register(cli('invite', 'PC'))).json()
    return {hostId, auth: `${hostId}.${hostKey}`}
  }
  // Resolves with the status and a paused socket. [early] is sent along with the request.
  const upgrade = (path, auth, early = '') => new Promise((done, fail) => {
    const socket = connect({port, host: '127.0.0.1', allowHalfOpen: true})
    let data = Buffer.alloc(0)
    socket.on('error', fail)
    socket.write(`GET /link/v1/${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: kinokoi-link\r\n`
      + (auth ? `Authorization: Bearer ${auth}\r\n` : '') + '\r\n' + early)
    const read = part => {
      data = Buffer.concat([data, part])
      const end = data.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.off('data', read)
      socket.pause()
      if (data.length > end + 4) socket.unshift(data.subarray(end + 4))
      socket.off('error', fail)
      socket.on('error', () => {})
      done({status: Number(data.toString('latin1', 9, 12)), socket})
    }
    socket.on('data', read)
    t.after(() => socket.destroy())
  })
  const lines = socket => {
    const found = [], readers = []
    let text = ''
    socket.on('data', data => {
      const parts = (text + data).split('\n')
      text = parts.pop()
      for (const part of parts) {
        const value = JSON.parse(part)
        if (readers.length) readers.shift()(value)
        else found.push(value)
      }
    })
    socket.resume()
    return () => found.length ? Promise.resolve(found.shift()) : new Promise(done => readers.push(done))
  }
  const pair = async (early, acceptEarly) => {
    const pc = await host()
    const next = lines((await upgrade('control', pc.auth)).socket)
    const phone = upgrade('connect/' + pc.hostId, null, early)
    const {stream} = await next()
    const desktop = await upgrade('accept/' + stream, pc.auth, acceptEarly)
    return {pc, next, phone: await phone, desktop}
  }
  return {dir, env, url, port, cli, register, host, upgrade, lines, pair}
}

// Iterating the socket would destroy it at the end, along with what it still has to send.
function collect(socket) {
  return new Promise((done, fail) => {
    const parts = []
    socket.on('data', part => parts.push(part)).on('end', () => done(Buffer.concat(parts))).on('error', fail).resume()
  })
}

function watchEnd(socket) {
  const state = {ended: false}
  const end = () => { state.ended = true; socket.destroy() }
  socket.on('end', end).on('close', end).resume()
  return state
}

test('an invite works once and secrets are stored as digests', async t => {
  const {cli, register, dir} = await setup(t)
  const invite = cli('invite', 'Friend')
  const first = await register(invite)
  assert.equal(first.status, 200)
  const {hostId, hostKey} = await first.json()
  assert.match(hostId, /^[0-9a-f]{32}$/)
  assert.equal((await register(invite)).status, 403)
  assert.equal((await register('nope')).status, 403)
  const state = readFileSync(join(dir, 'state.json'), 'utf8')
  assert(!state.includes(hostKey) && !state.includes(invite))
  assert.match(cli('hosts'), new RegExp(hostId + '.*Friend'))
})

test('registration attempts are limited per address', async t => {
  const {register} = await setup(t, {registrations: 3})
  for (let i = 0; i < 3; i++) assert.equal((await register('nope')).status, 403)
  assert.equal((await register('nope')).status, 429)
})

test('wrong credentials and unknown or offline hosts are refused', async t => {
  const {host, upgrade} = await setup(t)
  const pc = await host()
  assert.equal((await upgrade('control', pc.hostId + '.' + '0'.repeat(64))).status, 401)
  assert.equal((await upgrade('control')).status, 401)
  assert.equal((await upgrade('connect/' + pc.hostId)).status, 404)
  assert.equal((await upgrade('connect/' + '0'.repeat(32))).status, 404)
  assert.equal((await upgrade('accept/' + '0'.repeat(32), pc.auth)).status, 404)
  assert.equal((await upgrade('other')).status, 404)
})

test('a stream belongs to its host and is accepted once', async t => {
  const {host, upgrade, lines} = await setup(t)
  const a = await host(), b = await host()
  const next = lines((await upgrade('control', a.auth)).socket)
  const phone = upgrade('connect/' + a.hostId)
  const {stream} = await next()
  assert.equal((await upgrade('accept/' + stream, b.auth)).status, 404)
  assert.equal((await upgrade('accept/' + stream, a.auth)).status, 101)
  assert.equal((await phone).status, 101)
  assert.equal((await upgrade('accept/' + stream, a.auth)).status, 404)
})

test('relays megabytes both ways, including bytes sent with the request', async t => {
  const {pair} = await setup(t)
  const up = randomBytes(12e6), down = randomBytes(9e6)
  const {phone, desktop} = await pair('hello', 'world')
  assert.equal(phone.status, 101)
  assert.equal(desktop.status, 101)
  phone.socket.end(up)
  desktop.socket.end(down)
  const [atDesktop, atPhone] = await Promise.all([collect(desktop.socket), collect(phone.socket)])
  assert.deepEqual([atDesktop.length, atPhone.length], [up.length + 5, down.length + 5])
  assert.equal(sha(atDesktop), sha(Buffer.concat([Buffer.from('hello'), up])))
  assert.equal(sha(atPhone), sha(Buffer.concat([Buffer.from('world'), down])))
})

test('a slow reader holds the sender back', async t => {
  const {pair} = await setup(t)
  const {phone, desktop} = await pair()
  const data = randomBytes(64e6)
  let sent = false
  desktop.socket.end(data, () => { sent = true })
  await wait(600)
  assert.equal(sent, false, 'the relay buffered everything')
  assert.equal(sha(await collect(phone.socket)), sha(data))
})

test('closing one side closes the other and frees the slot', async t => {
  const {pair, upgrade} = await setup(t, {streams: 1})
  const {pc, next, phone, desktop} = await pair()
  assert.equal((await upgrade('connect/' + pc.hostId)).status, 503)
  const other = watchEnd(desktop.socket)
  phone.socket.destroy()
  await wait(100)
  assert.equal(other.ended, true)
  const again = upgrade('connect/' + pc.hostId)
  assert.equal((await upgrade('accept/' + (await next()).stream, pc.auth)).status, 101)
  assert.equal((await again).status, 101)
})

test('a host that never accepts times out and frees the slot', async t => {
  const {host, upgrade} = await setup(t, {accept: 150, streams: 1})
  const pc = await host()
  ;(await upgrade('control', pc.auth)).socket.resume()
  for (let i = 0; i < 2; i++) assert.equal((await upgrade('connect/' + pc.hostId)).status, 404)
})

test('idle streams end, busy ones stay', async t => {
  const {pair} = await setup(t, {idle: 300})
  const {phone, desktop} = await pair()
  const a = watchEnd(phone.socket), b = watchEnd(desktop.socket)
  for (let i = 0; i < 8; i++) { desktop.socket.write('x'); await wait(100) }
  assert.equal(a.ended || b.ended, false)
  await wait(700)
  assert.equal(a.ended && b.ended, true)
})

test('control connections: ping, replacement, silence and revocation', async t => {
  const {host, upgrade, lines, cli} = await setup(t, {ping: 60, silence: 400})
  const pc = await host()
  const first = (await upgrade('control', pc.auth)).socket
  assert.deepEqual(await lines(first)(), {type: 'ping'})
  const replaced = watchEnd(first)
  const second = (await upgrade('control', pc.auth)).socket
  const state = watchEnd(second)
  const pong = setInterval(() => second.write('{"type":"pong"}\n'), 50)
  t.after(() => clearInterval(pong))
  await wait(700)
  assert.equal(replaced.ended, true, 'replaced')
  assert.equal(state.ended, false, 'answering keeps it open')
  cli('revoke', pc.hostId)
  await wait(200)
  assert.equal(state.ended, true, 'revoked')
  const quiet = watchEnd((await upgrade('control', (await host()).auth)).socket)
  await wait(800)
  assert.equal(quiet.ended, true, 'silent')
})

test('malformed and oversized requests are refused', async t => {
  const {url, port} = await setup(t)
  assert.equal((await fetch(url + '/link/v1/hosts', {method: 'POST', body: '{'})).status, 400)
  assert.equal((await fetch(url + '/link/v1/hosts', {method: 'POST', body: 'x'.repeat(5000)})).status, 413)
  assert.equal((await fetch(url + '/', {headers: {big: 'x'.repeat(9000)}})).status, 431)
  assert.equal((await fetch(url + '/state.json')).status, 404)
  assert.equal((await fetch(url + '/', {method: 'DELETE'})).status, 405)
  const socket = connect(port, '127.0.0.1')
  socket.write('GET /link/v1/control HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  assert.match(String((await once(socket, 'data'))[0]), /^HTTP\/1.1 400/)
  socket.destroy()
})

test('publishes releases atomically and only upwards', async t => {
  const {dir, env, url, cli} = await setup(t)
  assert.equal((await fetch(url + '/android/latest.json')).status, 404)
  assert.match(await (await fetch(url)).text(), /no Android version/)
  const apk = join(dir, 'test.apk')
  const build = size => {
    const data = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), randomBytes(size)])
    writeFileSync(apk, data)
    return data
  }
  const first = build(30e6)
  cli('publish', apk, '0.7.0', '21')
  assert.deepEqual(await (await fetch(url + '/android/latest.json')).json(),
    {version: '0.7.0', code: 21, size: first.length, sha256: sha(first)})
  const download = await fetch(url + '/android/latest.apk')
  const second = build(4e6)
  cli('publish', apk, '0.7.1', '22')
  assert.equal(sha(Buffer.from(await download.arrayBuffer())), sha(first))
  assert.equal(sha(Buffer.from(await (await fetch(url + '/android/latest.apk')).arrayBuffer())), sha(second))
  const again = spawnSync(process.execPath, [command, 'publish', apk, '0.7.1', '22'], {env, encoding: 'utf8'})
  assert.equal(again.status, 1)
  assert.match(again.stderr, /not higher/)
  const html = await fetch(url + '/pair')
  assert.match(html.headers.get('content-security-policy'), /default-src 'none'/)
  assert.match(await html.text(), /Version 0\.7\.1/)
})

test('accepts signed uploads only, and only what was signed', async t => {
  const {url, cli, dir} = await setup(t, {uploads: 100})
  const {publicKey, privateKey} = generateKeyPairSync('ed25519')
  const apk = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), randomBytes(5e6)])
  const put = (release, body = apk, key = privateKey, prefix = 'kinokoi release\n') => {
    const header = Buffer.from(JSON.stringify(release))
    return fetch(url + '/android/latest.apk', {method: 'PUT', body, headers: {'x-release': header.toString('base64url'),
      'x-signature': sign(null, Buffer.concat([Buffer.from(prefix), header]), key).toString('base64url')}}).then(r => r.status, () => 'closed')
  }
  const refused = async (wanted, ...args) => {
    // A refusal can close the connection before the whole body was sent.
    assert([wanted, 'closed'].includes(await put(...args)))
    assert.equal((await fetch(url + '/android/latest.json')).status, 404)
  }
  const release = {version: '0.7.0', code: 21, size: apk.length, sha256: sha(apk)}
  await refused(403, release)
  cli('publisher', publicKey.export({format: 'der', type: 'spki'}).toString('base64url'))
  await refused(403, release, apk, generateKeyPairSync('ed25519').privateKey)
  await refused(403, release, apk, privateKey, '')
  const other = Buffer.from(apk)
  other[1000] ^= 1
  await refused(409, release, other)
  await refused(409, release, apk.subarray(0, 1e6))
  await refused(409, {...release, size: 1000}, apk)
  assert.equal(await put(release), 200)
  assert.deepEqual(await (await fetch(url + '/android/latest.json')).json(), release)
  assert.equal(sha(Buffer.from(await (await fetch(url + '/android/latest.apk')).arrayBuffer())), release.sha256)
  assert([409, 'closed'].includes(await put(release)))
  assert.equal(readdirSync(join(dir, 'android')).filter(name => name.endsWith('.tmp')).length, 0)
  cli('publisher', 'none')
  assert([403, 'closed'].includes(await put({...release, code: 22})))
})

/** Signs and uploads desktop releases the way scripts/publish-desktop.mjs does. */
function desktop({url, cli}) {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519')
  cli('publisher', publicKey.export({format: 'der', type: 'spki'}).toString('base64url'))
  const signature = (prefix, data) => sign(null, Buffer.concat([Buffer.from(prefix), Buffer.from(data)]), privateKey).toString('base64url')
  const file = (name, data) => ({name, sha256: sha(data), size: data.length, url: `${url}/desktop/files/${sha(data)}/${name}`})
  const announce = (platform, release, prefix = 'kinokoi desktop\n') => {
    const manifest = Buffer.from(JSON.stringify({schema: 1, platform, notes: '', ...release}))
    return fetch(`${url}/desktop/${platform}.json`, {method: 'PUT',
      body: JSON.stringify({signed: manifest.toString('base64url'), signature: signature(prefix, manifest)})})
  }
  const upload = (sum, body, signed = signature('kinokoi file\n', sum)) =>
    fetch(`${url}/desktop/files/${sum}`, {method: 'PUT', body, headers: {'x-signature': signed}}).then(r => r.status)
  return {file, announce, upload, signature}
}

test('desktop releases appear once every signed file is there', async t => {
  const context = await setup(t)
  const {url, dir} = context
  const {file, announce, upload, signature} = desktop(context)
  const [app, dll, setupFile, newer] = [3e6, 1000, 2e6, 1e6].map(size => randomBytes(size))
  const release = {version: 'v1.9', notes: '## New\n- Safe <b>notes</b>', files: [file('app.exe', app), file('mpv.dll', dll)], setup: file('setup.exe', setupFile)}
  const live = async () => (await fetch(url + '/desktop/windows.json')).status

  assert.equal((await announce('windows', release, 'kinokoi release\n')).status, 403, 'signed for something else')
  assert.equal((await announce('linux', {...release, platform: 'windows'})).status, 409, 'the other system')
  assert.equal((await announce('windows', {...release, files: [{...file('a', app), name: '../a'}]})).status, 409, 'a path as name')
  assert.equal(await upload(sha(app), app), 403, 'not announced')
  const first = await announce('windows', release)
  assert.equal(first.status, 202)
  assert.deepEqual((await first.json()).missing.sort(), [app, dll, setupFile].map(sha).sort())
  assert.equal(await live(), 404)
  assert.equal(await upload(sha(app), dll), 409, 'other content')
  assert.equal(await upload(sha(app), app, signature('kinokoi file\n', sha(dll))), 403)
  for (const data of [app, dll, setupFile]) assert.equal(await upload(sha(data), data), 200)
  assert.equal(await live(), 404, 'files alone publish nothing')
  assert.equal((await announce('windows', release)).status, 200)

  const listed = await (await fetch(url + '/desktop/windows.json')).json()
  assert.deepEqual(JSON.parse(Buffer.from(listed.signed, 'base64url')).files, release.files)
  assert.equal(sha(Buffer.from(await (await fetch(release.files[0].url)).arrayBuffer())), sha(app))
  const download = await fetch(url + '/desktop/windows/setup')
  assert.equal(download.url, release.setup.url)
  assert.match(download.headers.get('content-disposition'), /setup\.exe/)
  assert.equal(sha(Buffer.from(await download.arrayBuffer())), sha(setupFile))
  const html = await (await fetch(url)).text()
  assert.match(html, /Download for Windows/)
  assert.match(html, /v1\.9/)
  assert.ok(!html.includes('<b>notes'))

  // 1.10 is newer than 1.9, and unchanged files aren't asked for again.
  const next = {...release, version: 'v1.10', files: [file('app.exe', newer), file('mpv.dll', dll)]}
  assert.deepEqual((await (await announce('windows', next)).json()).missing, [sha(newer)])
  assert.equal(await upload(sha(newer), newer), 200)
  assert.equal((await announce('windows', next)).status, 200)
  assert.equal((await announce('windows', release)).status, 409, 'older')
  assert.equal((await fetch(release.files[0].url)).status, 200, 'an update in progress can finish')
  assert.equal((await announce('windows', {...next, version: 'v1.11'})).status, 200)
  assert.equal((await fetch(release.files[0].url)).status, 404, 'files of old releases go away')
  assert.ok(!readdirSync(join(dir, 'desktop', 'files')).includes(sha(app)))
})

test('the front page and its pictures', async t => {
  const {url} = await setup(t)
  const page = await fetch(url)
  const html = await page.text()
  assert.match(page.headers.get('content-security-policy'), /img-src data: 'self'/)
  for (const text of [/no Windows version/, /no Android version/, /no Linux version/]) assert.match(html, text)
  const pictures = [...html.matchAll(/src="(\/art\/[^"]+)" width="\d+" height="\d+"/g)]
  assert.equal(pictures.length, 6)
  for (const [, path] of pictures) {
    const response = await fetch(url + path)
    assert.equal(response.headers.get('content-type'), 'image/webp')
    assert.equal(Buffer.from(await response.arrayBuffer()).toString('latin1', 8, 12), 'WEBP')
  }
  assert.equal((await fetch(url + '/art/constructor')).status, 404)
})

test('install.sh installs, updates only what changed, and removes itself', {skip: process.platform !== 'linux' || process.getuid() === 0 || ['curl', 'xz'].some(tool => spawnSync(tool, ['--version']).error)}, async t => {
  const context = await setup(t)
  const {url, dir} = context
  const {file, announce, upload} = desktop(context)
  const home = join(dir, 'home'), app = join(home, '.local/lib/kinokoi')
  mkdirSync(home)
  const pack = (name, files) => {
    const from = join(dir, 'pack-' + name)
    rmSync(from, {recursive: true, force: true})
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(from, path, '..'), {recursive: true})
      writeFileSync(join(from, path), text, {mode: 0o755})
    }
    execFileSync('tar', ['-C', from, '-cJf', from + '.tar.xz', ...readdirSync(from)])
    return readFileSync(from + '.tar.xz')
  }
  const publish = async (version, app, runtime) => {
    const release = {version, files: [file('app.tar.xz', app), file('runtime.tar.xz', runtime)]}
    for (const sum of (await (await announce('linux', release)).json()).missing) await upload(sum, sum === sha(app) ? app : runtime)
    assert.equal((await announce('linux', release)).status, 200)
  }
  const install = (...args) => promisify(execFile)('sh', ['-c', `curl -fsSL ${url}/install.sh | sh -s -- "$@"`, 'sh', ...args],
    {env: {PATH: process.env.PATH, HOME: home, KINOKOI_SITE: url}}).then(({stdout}) => ({code: 0, text: stdout}), ({code, stderr}) => ({code, text: stderr}))
  const read = path => readFileSync(join(app, path), 'utf8')

  const early = await install()
  assert.equal(early.code, 1)
  assert.match(early.text, /no Linux version/)
  const runtime = pack('runtime', {'libcef.so': 'cef', 'locales/en.pak': 'en', 'locales/old.pak': 'old'})
  await publish('v1.1', pack('app', {'anime-player': 'one'}), runtime)
  assert.match((await install()).text, /Installing Kinokoi v1\.1/, 'an install that failed can be repeated')
  assert.equal(read('anime-player') + read('locales/en.pak') + read('VERSION.txt'), 'oneenv1.1')
  assert.match(readFileSync(join(home, '.local/share/applications/kinokoi.desktop'), 'utf8'), /^Name=Kinokoi$/m)

  writeFileSync(join(app, 'libcef.so'), 'kept')
  await publish('v1.2', pack('app', {'anime-player': 'two'}), runtime)
  await install()
  assert.equal(read('anime-player') + read('libcef.so') + read('VERSION.txt'), 'twokeptv1.2')
  await publish('v1.3', pack('app', {'anime-player': 'two'}), pack('runtime', {'libcef.so': 'new', 'locales/en.pak': 'en'}))
  await install()
  assert.equal(read('libcef.so'), 'new')
  assert.ok(!existsSync(join(app, 'locales/old.pak')))

  assert.equal((await install('--uninstall')).code, 0)
  assert.ok(!existsSync(app) && !existsSync(join(home, '.local/bin/kinokoi')))
  mkdirSync(app, {recursive: true})
  writeFileSync(join(app, 'mine'), 'x')
  assert.match((await install()).text, /already has something else/)
  assert.match((await install('--uninstall')).text, /isn't installed/)
  assert.equal(read('mine'), 'x')
})

test('the admin page needs its password and manages invites and PCs', async t => {
  const {url, cli, dir, register, pair} = await setup(t, {logins: 4})
  const call = (action, body = {}, headers = {}) =>
    fetch(url + '/admin/' + action, {method: 'POST', headers: {'X-Kinokoi': '1', ...headers}, body: JSON.stringify(body)})
  assert.equal((await call('login', {password: ''})).status, 403, 'no password was set yet')
  const password = () => /: (\S+)/.exec(cli('admin'))[1]
  const old = password(), current = password()
  assert.equal((await call('login', {password: old})).status, 403)
  const login = await call('login', {password: ` ${current}\n`})
  assert.equal(login.status, 200)
  const set = login.headers.get('set-cookie')
  for (const part of ['__Host-', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/']) assert(set.includes(part), part)
  const Cookie = set.split(';')[0]
  for (const action of ['state', 'invite', 'cancel', 'revoke', 'logout', 'nothing']) {
    assert.equal((await call(action, {label: 'x'})).status, 401, action)
    assert.equal((await call(action, {label: 'x'}, {Cookie: '__Host-kinokoi=' + '0'.repeat(64)})).status, 401, action)
    assert.equal((await call(action, {label: 'x'}, {Cookie, 'X-Kinokoi': ''})).status, 403, action)
  }
  const as = (action, body) => call(action, body, {Cookie})
  const state = async () => (await as('state')).json()

  const {code} = await (await as('invite', {label: 'Friend'})).json()
  const spare = await (await as('invite', {label: 'Spare'})).json()
  assert.equal((await as('invite', {label: ' '})).status, 400)
  let now = await state()
  assert.deepEqual(now.invites.map(i => i.label).sort(), ['Friend', 'Spare'])
  assert.equal((await as('cancel', {id: now.invites.find(i => i.label === 'Spare').id})).status, 200)
  assert.equal((await register(spare.code)).status, 403)
  assert.equal((await register(code)).status, 200)
  for (const id of ['__proto__', 5, null, 'ab']) assert.equal((await as('revoke', {id})).status, 400)
  assert.equal((await as('revoke', {id: 'ab'.repeat(16)})).status, 404)

  const {pc, phone, desktop} = await pair()
  now = await state()
  assert.deepEqual(now.hosts.map(h => [h.label, h.online]).sort(), [['Friend', false], ['PC', true]])
  assert(!JSON.stringify(now).includes(createHash('sha256').update(pc.auth.split('.')[1]).digest('hex')), 'keys stay on the server')
  const ends = [phone.socket, desktop.socket].map(watchEnd)
  assert.equal((await as('revoke', {id: pc.hostId})).status, 200)
  await wait(200)
  assert(ends.every(end => end.ended), 'open connections end at once')
  assert.deepEqual((await state()).hosts.map(h => h.label), ['Friend'])

  const saved = readFileSync(join(dir, 'state.json'), 'utf8')
  assert(!saved.includes(current) && !saved.includes(Cookie.split('=')[1]) && !saved.includes(code))
  assert.equal((await as('logout')).status, 200)
  assert.equal((await as('state')).status, 401)
  assert.equal((await call('login', {password: 'x'})).status, 403)
  assert.equal((await call('login', {password: current})).status, 429)
})

test('remembers when a PC was last online', async t => {
  const {host, upgrade, dir} = await setup(t)
  const pc = await host()
  const {socket} = await upgrade('control', pc.auth)
  socket.destroy()
  await wait(200)
  assert(Date.now() - Date.parse(JSON.parse(readFileSync(join(dir, 'state.json'))).hosts[pc.hostId].seen) < 5000)
})
