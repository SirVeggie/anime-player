import { createHash } from 'node:crypto'

// The payload stays in the browser. It is checked and handed to the app, nothing else.
const pairScript = `
const match = /^#([A-Za-z0-9_-]{40,4096})$/.exec(location.hash)
if (match) {
  document.getElementById('open').href = 'kinokoi://pair#' + match[1]
  document.body.classList.add('pairing')
}
addEventListener('hashchange', () => location.reload())
`
const style = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;grid-template-columns:minmax(0,1fr);place-items:center;padding:20px 16px;background:radial-gradient(90% 60% at 50% 0,#15233d,transparent) no-repeat #0a0d14;color:#eef1f7;font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:380px}
header{margin-bottom:24px;text-align:center}
header img{display:block;width:88px;height:88px;margin:0 auto 12px}
h1{margin:0 0 4px;font-size:30px;line-height:1.2;letter-spacing:-.02em}
h2{margin:0 0 4px;font-size:17px}
p{margin:0;color:#a3adc0;text-wrap:balance}
section{padding:20px;border-radius:16px;background:#121826}
section+section{margin-top:12px}
a.button{display:block;margin-top:16px;padding:13px 16px;border-radius:10px;background:#58a6ff;color:#06101f;text-align:center;font-weight:600;text-decoration:none}
a.button:hover{background:#7ab8ff}
ol{margin:16px 0 0;padding-left:20px;color:#a3adc0;font-size:14px}
li+li{margin-top:4px}
#pair{display:none}
.pairing #pair{display:block}
.pairing header{display:flex;align-items:center;justify-content:center;gap:12px;margin-bottom:16px}
.pairing header img{width:48px;height:48px;margin:0}
.pairing header h1{margin:0}
.pairing header p{display:none}
.pairing #get a.button{background:#223049;color:#eef1f7}
.pairing #get a.button:hover{background:#2c3e5e}
a:focus-visible{outline:3px solid #9cc7ff;outline-offset:2px}
`
// The app's icon, src/assets/koi.svg.
const icon = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="6 6 88 88"><linearGradient id="fade" gradientUnits="userSpaceOnUse" x1="58" y1="66" x2="89" y2="56"><stop stop-color="#58a6ff"/><stop offset="1" stop-color="#ba82ff"/></linearGradient><path fill="#8ab7ff" d="M25 35Q8 38 7 55Q13 49 23 50ZM32 35Q47 38 42 55Q36 53 31 48Z"/><clipPath id="skin2"><path d="M60 60 C46 68 39 73 38 62 C37 55 37 46 38 40 C39 32 45 34 55 39 C65 44 71 50 77 46 C89 38 76 13 52 12 C30 11 13 30 13 51 C13 77 37 96 63 72 C70 65.5 80 66.5 89 69 C85 63 79 60.5 73 59.7 C81.5 58.55 86.5 53.7 88 46.2 Q74.4 51.771 60 60Z"/></clipPath><g clip-path="url(#skin2)"><rect width="100" height="100" fill="#f6f6f6"/><path fill="#58a6ff" d="M44 8C60 21 41 25 57 32C68 37 63 18 83 26L73 6ZM10 35C19 23 29 43 48 37L43 62C26 47 17 51 9 62ZM19 84C34 77 28 69 44 60L49 65Q54 78 44 90L19 90Z"/><path fill="url(#fade)" d="M53 62Q64 65 63 77L96 78L96 33L77 49Z"/></g><circle cx="72" cy="37" r="3.6" fill="#0a0c12"/><circle cx="73" cy="36" r="1.1" fill="#fff"/><circle cx="81" cy="17" r="3" fill="#58a6ff"/><circle cx="73" cy="11" r="1.6" fill="#58a6ff"/></svg>')
const source = text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`

function document(title, body, script, {css = style, connect = "'none'"} = {}) {
  return {
    csp: `default-src 'none'; script-src ${source(script)}; style-src ${source(css)}; img-src data:; connect-src ${connect}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    text: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="theme-color" content="#0a0d14"><title>${title}</title><link rel="icon" href="${icon}"><style>${css}</style></head><body>${body}<script>${script}</script></body></html>`,
  }
}

export function page(release) {
  const get = release ? `<p>Version ${release.version}, ${Math.round(release.size / 1e6)} MB</p>
<a class="button" href="/android/latest.apk">Download for Android</a>
<ol><li>Open the downloaded file.</li><li>If Android asks, allow your browser to install apps.</li><li>Tap Install, then open Kinokoi.</li></ol>`
    : '<p>There is no Android version to download yet.</p>'
  return document('Kinokoi', `<main>
<header><img src="${icon}" alt=""><h1>Kinokoi</h1><p>Watch the anime on your PC from your phone or tablet, online or offline.</p></header>
<section id="pair"><h2>Connect to your PC</h2><p>Already have the app? Open it to finish pairing. If not, get it below, then come back to this page.</p>
<a class="button" id="open" href="#">Open in Kinokoi</a></section>
<section id="get"><h2>Get the app</h2>${get}</section>
</main>`, pairScript)
}

// Like a pairing link, the code after # never reaches the server from here.
const inviteScript = `
const match = /^#([a-z0-9-]{10,60})$/.exec(location.hash)
if (match) {
  document.getElementById('open').href = 'anime-player://invite#' + match[1]
  document.getElementById('code').textContent = match[1]
  document.body.classList.add('valid')
}
addEventListener('hashchange', () => location.reload())
`
const inviteStyle = style + `
.valid #broken,body:not(.valid) #join{display:none}
code{display:block;margin-top:8px;padding:10px;border-radius:8px;background:#0a0d14;color:#eef1f7;font:14px ui-monospace,monospace;text-align:center;overflow-wrap:anywhere;user-select:all}
details{margin-top:16px;color:#a3adc0;font-size:14px}
summary{cursor:pointer}
section a:not(.button){color:#8ab7ff}
`
export function invitePage() {
  return document('Join Kinokoi', `<main>
<header><img src="${icon}" alt=""><h1>You’re invited</h1><p>Watch the anime on your PC from your phone or tablet, wherever you are.</p></header>
<section id="join"><h2>Open this on your PC</h2><p>Use the PC that has your anime. The invite works for one PC.</p>
<a class="button" id="open" href="#">Open in Kinokoi</a>
<ol><li>No Kinokoi on this PC yet? <a href="https://github.com/SirVeggie/anime-player/releases/latest" rel="noreferrer">Get it here</a>, start it once, then come back to this page.</li>
<li>In Kinokoi, choose Pair a device and scan the code with your phone or tablet.</li></ol>
<details><summary>The button does nothing?</summary>In Kinokoi, open Settings, Device access, turn it on and paste this under From anywhere:<code id="code"></code></details></section>
<section id="broken"><h2>This link is incomplete</h2><p>Copy the whole link, or ask for a new one.</p></section>
</main>`, inviteScript, {css: inviteStyle})
}

const adminScript = `
const $ = id => document.getElementById(id)
const show = view => { for (const id of ['login', 'panel']) $(id).hidden = id !== view }
const say = text => { $('error').textContent = text; $('error').hidden = !text }
async function call(action, body = {}) {
  let res
  try {
    res = await fetch('/admin/' + action, {method: 'POST', headers: {'X-Kinokoi': '1'}, body: JSON.stringify(body)})
  } catch { throw Error('Can’t reach the server.') }
  if (res.status === 401) { show('login'); throw Error('') }
  if (res.status === 429) throw Error('Too many attempts. Wait a minute and try again.')
  if (res.status === 403 && action === 'login') throw Error('Wrong password.')
  if (!res.ok && res.status !== 404) throw Error('That didn’t work. Try again.')
  return res.json()
}
// Runs one action at a time per control, and shows what went wrong.
async function run(control, work) {
  if (control?.disabled) return
  if (control) control.disabled = true
  try { say(''); await work() } catch (e) { say(e.message) } finally { if (control) control.disabled = false }
}
const day = text => text ? new Date(text).toLocaleString([], {dateStyle: 'medium', timeStyle: 'short'}) : ''
let asking = null
function row(item, detail, online, verb, question, action) {
  const li = document.createElement('li'), text = document.createElement('div'), name = document.createElement('strong'), small = document.createElement('small')
  name.textContent = item.label
  small.textContent = asking === item.id ? question : detail
  if (online) li.className = 'online'
  text.append(name, small)
  li.append(text)
  const button = (label, kind, click) => {
    const b = document.createElement('button')
    b.type = 'button'; b.textContent = label; b.className = kind; b.onclick = () => click(b)
    b.setAttribute('aria-label', label + ' ' + item.label)
    li.append(b)
  }
  if (asking === item.id) {
    button('Keep', '', () => { asking = null; draw() })
    button(verb, 'danger', b => run(b, async () => { await call(action, {id: item.id}); asking = null; if (action === 'cancel') $('fresh').hidden = true; await load() }))
  } else button(verb, '', () => { asking = item.id; draw() })
  return li
}
let state = null
function draw() {
  $('hosts').replaceChildren(...state.hosts.map(h => row(h, h.online ? 'Online now' : h.seen ? 'Last online ' + day(h.seen) : 'Joined ' + day(h.created),
    h.online, 'Remove', 'Its devices will only work at home. It needs a new invite to come back.', 'revoke')))
  $('invites').replaceChildren(...state.invites.map(i => row(i, i.created ? 'Made ' + day(i.created) : 'Not used yet',
    false, 'Delete', 'The link stops working.', 'cancel')))
  $('noHosts').hidden = state.hosts.length > 0
  $('waiting').hidden = !state.invites.length
  $('release').textContent = state.release ? 'Android app ' + state.release : 'No Android app yet'
}
async function load() {
  const next = await call('state')
  // Drawing again would drop keyboard focus, so only do it for a change.
  if (JSON.stringify(next) !== JSON.stringify(state)) { state = next; draw() }
  show('panel')
}
$('login').onsubmit = e => { e.preventDefault(); run($('enter'), async () => {
  await call('login', {password: $('password').value})
  $('password').value = ''
  await load()
}) }
$('create').onsubmit = e => { e.preventDefault(); run($('make'), async () => {
  const label = $('label').value.trim()
  const {code} = await call('invite', {label})
  $('link').value = location.origin + '/invite#' + code
  $('for').textContent = 'Invite for ' + label
  $('copy').textContent = 'Copy link'
  $('fresh').hidden = false
  $('label').value = ''
  await load()
}) }
$('copy').onclick = async () => {
  $('link').select()
  try { await navigator.clipboard.writeText($('link').value); $('copy').textContent = 'Copied' }
  catch { $('copy').textContent = 'Press Ctrl+C' }
}
$('leave').onclick = () => run($('leave'), async () => { await call('logout'); state = null; $('fresh').hidden = true; $('link').value = ''; show('login') })
const refresh = () => { if (!document.hidden && !$('panel').hidden) load().catch(() => {}) }
setInterval(refresh, 10000)
document.addEventListener('visibilitychange', refresh)
load().catch(e => { show('login'); say(e.message) })
`
const adminStyle = style + `
body{place-items:start center}
main{max-width:520px}
[hidden]{display:none!important}
header{display:flex;align-items:center;gap:12px;margin:4px 0 20px;text-align:left}
header img{width:44px;height:44px;margin:0}
header h1{margin:0;flex:1;font-size:22px}
form{display:flex;gap:8px;margin-top:12px}
input{flex:1;min-width:0;padding:11px 12px;border:1px solid #2a3650;border-radius:10px;background:#0a0d14;color:inherit;font:inherit}
button{padding:10px 14px;border:0;border-radius:10px;background:#223049;color:#eef1f7;font:inherit;font-weight:600;cursor:pointer}
button:hover{background:#2c3e5e}
button:disabled{opacity:.5;cursor:default}
button.primary{background:#58a6ff;color:#06101f}
button.primary:hover{background:#7ab8ff}
button.danger{background:#5c2530;color:#ffd9de}
button.danger:hover{background:#74303d}
button:focus-visible,input:focus-visible{outline:3px solid #9cc7ff;outline-offset:2px}
ul{margin:8px 0 0;padding:0;list-style:none}
ul li{display:flex;align-items:center;gap:8px;margin:0;padding:12px 0;border-top:1px solid #1f293d}
ul li:first-child{border-top:0}
ul li:last-child{padding-bottom:0}
li div{flex:1;min-width:0}
li strong{display:block;overflow-wrap:anywhere}
li strong::before{content:"";display:inline-block;width:8px;height:8px;margin-right:8px;border-radius:50%;background:#4a566f;vertical-align:2px}
li.online strong::before{background:#4fd18b}
#invites strong::before{display:none}
small{color:#a3adc0;font-size:14px}
#fresh{margin-top:16px;padding-top:16px;border-top:1px solid #1f293d}
#error{margin-bottom:12px;padding:12px 16px;border-radius:10px;background:#3a1a22;color:#ffd9de}
footer{margin-top:16px;color:#7f8aa0;font-size:14px;text-align:center}
footer button{padding:8px;background:none;color:#8ab7ff;font-weight:400}
footer button:hover{background:none;text-decoration:underline}
`
export function adminPage() {
  return document('Kinokoi admin', `<main>
<header><img src="${icon}" alt=""><h1>Kinokoi admin</h1></header>
<p id="error" role="alert" hidden></p>
<form id="login" hidden><input id="password" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" required><button class="primary" id="enter">Sign in</button></form>
<div id="panel" hidden>
<section><h2>Invite a PC</h2><p>Each PC needs its own invite before its devices can connect from anywhere.</p>
<form id="create"><input id="label" maxlength="60" placeholder="Whose PC is it?" aria-label="Whose PC is it?" autocomplete="off" required><button class="primary" id="make">Create invite</button></form>
<div id="fresh" hidden><strong id="for"></strong><p>Send this link. It works for one PC, and you can’t see it again later.</p>
<form><input id="link" readonly aria-label="Invite link"><button type="button" class="primary" id="copy">Copy link</button></form></div></section>
<section id="waiting"><h2>Unused invites</h2><ul id="invites"></ul></section>
<section><h2>PCs</h2><p id="noHosts">No PC has joined yet.</p><ul id="hosts"></ul></section>
<footer><span id="release"></span> · <button type="button" id="leave">Sign out</button></footer>
</div></main>`, adminScript, {css: adminStyle, connect: "'self'"})
}
