// The owner's page: invites and the PCs that joined. Signing in needs the password from `cli.mjs admin`.
import { createHash, randomBytes } from 'node:crypto'
import { changeState, readState } from './state.mjs'
import { latest } from './releases.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')
const LIFE = 90 * 24 * 3600_000
const COOKIE = '__Host-kinokoi'
const isId = (id, size) => typeof id === 'string' && id.length === size && /^[0-9a-f]+$/.test(id)

/** 120 random bits, without letters that look like digits. */
export function newCode() {
  const letters = 'abcdefghijkmnpqrstuvwxyz23456789'
  return [...randomBytes(24)].map(b => letters[b & 31]).join('').match(/.{6}/g).join('-')
}

/** Returns the code. Only its digest is stored. */
export function newInvite(dir, label) {
  const code = newCode()
  changeState(dir, state => { state.invites[digest(code)] = {label: label.trim().slice(0, 60), created: new Date().toISOString()} })
  return code
}

/** Replaces the password and signs everyone out. It is random, so a plain digest is enough. */
export function newPassword(dir) {
  const password = newCode()
  changeState(dir, state => { state.admin = {password: digest(password), sessions: {}} })
  return password
}

const cookie = (value, age) => `${COOKIE}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Strict`
const session = req => {
  const [, token] = new RegExp(`(?:^|; )${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec(req.headers.cookie ?? '') ?? []
  return token && digest(token)
}

/**
 * Answers requests below /admin/. [relay] knows who is online and can cut a PC off.
 * Results are [status, body, headers].
 */
export async function admin(dir, req, action, body, allowed, relay) {
  // Other sites can't send this header, on top of the cookie being SameSite.
  if (req.headers['x-kinokoi'] !== '1') return [403]
  if (action === 'login') {
    if (!allowed()) return [429]
    const token = randomBytes(32).toString('hex')
    const ok = typeof body?.password === 'string' && changeState(dir, state => {
      // Digests of random secrets, so comparing them reveals nothing useful.
      if (!state.admin || digest(body.password.trim()) !== state.admin.password) return false
      const {sessions} = state.admin
      for (const id in sessions) if (Date.parse(sessions[id]) < Date.now()) delete sessions[id]
      sessions[digest(token)] = new Date(Date.now() + LIFE).toISOString()
    }) !== false
    return ok ? [200, {}, {'Set-Cookie': cookie(token, LIFE / 1000)}] : [403]
  }
  const id = session(req)
  const until = id && readState(dir).admin?.sessions[id]
  if (!until || Date.parse(until) < Date.now()) return [401]

  if (action === 'state') {
    const {hosts, invites} = readState(dir)
    const newest = (a, b) => b.created.localeCompare(a.created)
    return [200, {
      release: latest(dir)?.version ?? null,
      hosts: Object.entries(hosts).map(([id, {label, created, seen}]) =>
        ({id, label, created, seen: seen ?? null, online: relay.online(id)})).sort(newest),
      invites: Object.entries(invites).map(([id, {label, created}]) => ({id, label, created: created ?? ''})).sort(newest),
    }]
  }
  if (action === 'logout') {
    changeState(dir, state => { delete state.admin?.sessions[id] })
    return [200, {}, {'Set-Cookie': cookie('', 0)}]
  }
  if (action === 'invite') {
    if (typeof body?.label !== 'string' || !body.label.trim()) return [400]
    return [200, {code: newInvite(dir, body.label)}]
  }
  const [list, size] = {cancel: ['invites', 64], revoke: ['hosts', 32]}[action] ?? []
  if (!list) return [404]
  if (!isId(body?.id, size)) return [400]
  const removed = changeState(dir, state => Object.hasOwn(state[list], body.id) && delete state[list][body.id])
  if (action === 'revoke') relay.cut(body.id)
  return removed ? [200, {}] : [404]
}
