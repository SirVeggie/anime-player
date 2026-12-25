import { createHash } from 'node:crypto'
import { art } from './art.mjs'
import { document, icon } from './page.mjs'

export const images = new Map(Object.entries(art).map(([name, {data}]) => [name, Buffer.from(data, 'base64')]))
// Browsers keep the pictures, so a changed one gets a new address.
const versions = new Map([...images].map(([name, data]) => [name, createHash('sha256').update(data).digest('hex').slice(0, 8)]))
const picture = (name, alt, more = '') => {
  const {width, height} = art[name]
  return `<img src="/art/${name}?${versions.get(name)}" width="${width}" height="${height}" alt="${alt}" ${more}>`
}
const escape = text => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt()};`)
const size = bytes => Math.round(bytes / 1e6) + ' MB'

/** Release notes are headings and bullets. Anything else becomes plain text. */
function notes(text) {
  let html = '', list = false
  for (const line of text.split('\n').map(line => line.trim()).filter(Boolean)) {
    const [, bullet] = /^[-*] (.*)$/.exec(line) ?? []
    if (list && bullet === undefined) html += '</ul>'
    if (!list && bullet !== undefined) html += '<ul>'
    list = bullet !== undefined
    html += list ? `<li>${escape(bullet)}</li>` : line.startsWith('#') ? `<h4>${escape(line.replace(/^#+ */, ''))}</h4>` : `<p>${escape(line)}</p>`
  }
  return html + (list ? '</ul>' : '')
}

// Puts the visitor's own system first. Everything works without it.
const script = `
const system = /Android/.test(navigator.userAgent) ? 'android' : /Windows/.test(navigator.userAgent) ? 'windows' : /Linux/.test(navigator.userAgent) ? 'linux' : ''
const own = system && document.querySelector('.hero [data-system="' + system + '"]')
if (own) {
  for (const link of document.querySelectorAll('.hero .button')) link.hidden = link !== own
  own.classList.add('primary')
}
const copy = document.getElementById('copy')
if (copy) copy.onclick = async () => {
  const command = document.getElementById('command')
  try { await navigator.clipboard.writeText(command.textContent); copy.textContent = 'Copied' }
  catch { getSelection().selectAllChildren(command); copy.textContent = 'Press Ctrl+C' }
  setTimeout(() => { copy.textContent = 'Copy' }, 2000)
}
`

const style = `
:root{color-scheme:dark;--back:#0a0d14;--card:#121826;--line:#1f293d;--text:#eef1f7;--soft:#a3adc0;--blue:#58a6ff}
*{box-sizing:border-box}
html{scroll-behavior:smooth;scroll-padding-top:24px}
body{margin:0;background:var(--back);color:var(--text);font:17px/1.6 system-ui,sans-serif}
img{display:block;max-width:100%;height:auto}
h1,h2,h3,h4,p{margin:0}
h1,h2,h3{line-height:1.15;letter-spacing:-.025em;text-wrap:balance}
h1{font-size:clamp(38px,6vw,68px)}
h2{font-size:clamp(28px,3.6vw,42px)}
h3{font-size:22px}
p{color:var(--soft);text-wrap:pretty}
a{color:#8ab7ff}
a:focus-visible,button:focus-visible,summary:focus-visible{outline:3px solid #9cc7ff;outline-offset:3px}
[hidden]{display:none!important}
.wrap{width:min(1160px,100% - 40px);margin:0 auto}
nav{display:flex;align-items:center;gap:28px;padding:22px 0}
nav .brand{display:flex;align-items:center;gap:10px;margin-right:auto;color:var(--text);font-size:19px;font-weight:700;text-decoration:none}
nav .brand img{width:34px;height:34px}
nav a:not(.brand){color:var(--soft);font-size:15px;text-decoration:none}
nav a:not(.brand):hover{color:var(--text)}
.button{display:inline-block;padding:14px 22px;border:0;border-radius:12px;background:#1d2739;color:var(--text);font:inherit;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}
.button:hover{background:#293650}
.button.primary{background:var(--blue);color:#06101f}
.button.primary:hover{background:#7ab8ff}
.hero{padding:clamp(36px,6vw,76px) 0 0}
body::before{content:"";position:absolute;z-index:-1;inset:0 0 auto;height:900px;background:radial-gradient(44% 60% at 30% 20%,#1c3563,transparent),radial-gradient(34% 50% at 72% 45%,#35225f,transparent)}
.hero .lead{max-width:620px;margin:22px 0 30px;font-size:clamp(18px,2vw,21px)}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px}
.stage{position:relative;margin-top:clamp(40px,6vw,72px);padding-right:clamp(0px,9vw,110px)}
.window{overflow:hidden;border:1px solid #2a3650;border-radius:14px;box-shadow:0 40px 90px #0009}
.phone{border:6px solid #1a2233;border-radius:34px;background:#000;box-shadow:0 30px 70px #000b;overflow:hidden}
.stage .phone{position:absolute;right:0;bottom:-46px;width:clamp(110px,21vw,236px)}
section{padding-top:clamp(88px,12vw,150px)}
.split{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);align-items:center;gap:clamp(32px,6vw,80px)}
.split.flip{grid-template-columns:minmax(0,7fr) minmax(0,5fr)}
.split p{margin-top:18px}
h2+p{margin-top:12px}
.card h3+p{margin-top:8px}
.points{display:grid;gap:18px;margin:26px 0 0;padding:0;list-style:none}
.points li{padding-left:18px;border-left:2px solid #2d4c7c;color:var(--soft)}
.points strong{display:block;color:var(--text)}
.pair{display:flex;justify-content:center;align-items:flex-start;gap:clamp(14px,2.4vw,30px)}
.pair .phone{width:min(47%,250px)}
.pair .phone:last-child{margin-top:54px}
.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;margin-top:36px}
.card{padding:clamp(22px,3vw,34px);border:1px solid var(--line);border-radius:20px;background:var(--card)}
.card.wide{grid-column:1/-1}
.card .version{font-size:15px}
.card .button{margin-top:22px}
.card ol,.card details{margin:22px 0 0;color:var(--soft);font-size:15px}
.card ol{padding-left:20px}
.card li+li{margin-top:6px}
.command{display:flex;align-items:center;gap:10px;margin-top:22px;padding:8px 8px 8px 18px;border:1px solid #2a3650;border-radius:12px;background:#080b11}
.command code{flex:1;min-width:0;padding:7px 0;overflow-x:auto;font:15px/1.5 ui-monospace,monospace;white-space:nowrap}
.command .button{margin:0;padding:9px 16px;font-size:15px}
summary{cursor:pointer}
details[open] summary{margin-bottom:10px;color:var(--text)}
details code{color:var(--text);font:14px ui-monospace,monospace;overflow-wrap:anywhere}
.after,.news{margin-top:22px;color:var(--soft);font-size:15px}
.news h4{margin-top:14px;color:var(--text);font-size:15px}
.news ul{margin:6px 0 0;padding-left:20px}
footer{display:flex;flex-wrap:wrap;gap:8px 24px;margin-top:clamp(80px,10vw,130px);padding:26px 0 40px;border-top:1px solid var(--line);color:#7f8aa0;font-size:15px}
footer span{margin-right:auto}
@media(max-width:820px){
.split,.split.flip,.cards{grid-template-columns:minmax(0,1fr)}
.split.flip .text{order:-1}
nav{gap:20px}
}
@media(max-width:480px){nav .code{display:none}.stage .phone{border-width:4px;border-radius:20px;bottom:-60px}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
`

const COMMAND = 'curl -fsSL https://kinokoi.sirveggie.com/install.sh | sh'

export function landingPage({android, windows, linux}) {
  const buttons = [
    windows?.setup && ['windows', '/desktop/windows/setup', 'Download for Windows'],
    android && ['android', '/android/latest.apk', 'Download for Android'],
    linux && ['linux', '#linux', 'Install on Linux'],
  ].filter(Boolean).map(([system, href, label], i) => `<a class="button${i ? '' : ' primary'}" data-system="${system}" href="${href}">${label}</a>`)
  return document('Kinokoi', `<div class="wrap">
<nav><a class="brand" href="/"><img src="${icon}" alt="">Kinokoi</a><a href="#features">Features</a><a href="#download">Download</a><a class="code" href="https://github.com/SirVeggie/anime-player">Source code</a></nav>
<header class="hero"><h1>Your anime library, on every screen you own.</h1>
<p class="lead">Kinokoi plays the anime on your PC, and brings the same library to your phone and tablet. Stream it, or take episodes with you.</p>
<div class="actions">${buttons.join('')}<a href="#download">All downloads</a></div>
<div class="stage"><div class="window">${picture('library.webp', 'Kinokoi on a PC, showing a category with twelve series', 'fetchpriority="high"')}</div><div class="phone">${picture('phone-home.webp', 'The same library in the Android app')}</div></div></header>

<section id="features" class="split"><div class="text"><h2>Point it at your folders</h2><p>No importing and no renaming. Kinokoi sorts the video files you already have into series and episodes, and notices new ones by itself.</p>
<ul class="points"><li><strong>Always the right episode</strong>One key plays the next one, from where you stopped.</li><li><strong>AniList, if you use it</strong>Finished episodes update your list.</li><li><strong>Any format</strong>mpv does the playing, with styled subtitles and hardware decoding.</li></ul></div>
<div class="window">${picture('episodes.webp', 'The episode list of a series', 'loading="lazy"')}</div></section>

<section class="split flip"><div class="window">${picture('player.webp', 'The player with its controls showing', 'loading="lazy"')}</div>
<div class="text"><h2>Openings, once is enough</h2><p>Kinokoi listens for the music that episodes share, marks where openings and endings are, and skips them if you like. The first episode can keep its own.</p></div></section>

<section class="split"><div class="text"><h2>Leave the PC at home</h2><p>Scan a code once, and your phone has your library.</p>
<ul class="points"><li><strong>Stream</strong>In original quality at home, or a smaller one on mobile data.</li><li><strong>Download</strong>Onto the phone, an SD card or a USB drive. The series you are watching goes first.</li><li><strong>Pick up anywhere</strong>Stop on the phone, continue on the PC. Watching offline counts too, and syncs later.</li></ul></div>
<div class="pair"><div class="phone">${picture('phone-series.webp', 'A series on a phone', 'loading="lazy"')}</div><div class="phone">${picture('phone-downloads.webp', 'Downloads on a phone', 'loading="lazy"')}</div></div></section>

<section><h2>Yours stays yours</h2><div class="cards"><div class="card"><h3>No account, no cloud</h3><p>Your videos stay on your PC. Devices connect to it directly at home.</p></div>
<div class="card"><h3>Private on the way</h3><p>Away from home, a relay passes the connection along. It is encrypted between your phone and your PC, so the relay can’t see what you watch. The relay is by invitation.</p></div></div></section>

<section id="download"><h2>Get Kinokoi</h2><p>Start with the PC that has your anime, then add your phone or tablet.</p><div class="cards">
<div class="card"><h3>Windows</h3>${windows?.setup ? `<p class="version">${windows.version}, ${size(windows.setup.size)}, for 64-bit Windows 10 and 11</p>
<a class="button primary" href="/desktop/windows/setup">Download for Windows</a>
<ol><li>Open the downloaded file and follow the setup.</li><li>Windows may say it protected your PC, because Kinokoi isn’t signed with a paid certificate. Choose More info, then Run anyway.</li></ol>` : '<p class="version">There is no Windows version to download yet.</p>'}</div>
<div class="card"><h3>Android</h3>${android ? `<p class="version">${android.version}, ${size(android.size)}, for Android 8 or later</p>
<a class="button primary" href="/android/latest.apk">Download for Android</a>
<ol><li>Open the downloaded file. If Android asks, allow your browser to install apps.</li><li>In Kinokoi on your PC, open Settings, Device access, and choose Pair a device. Then scan the code.</li></ol>` : '<p class="version">There is no Android version to download yet.</p>'}</div>
<div class="card wide" id="linux"><h3>Linux</h3>${linux ? `<p class="version">${linux.version}, about ${size(linux.files.reduce((sum, file) => sum + file.size, 0))}, for 64-bit x86</p>
<div class="command"><code id="command">${COMMAND}</code><button class="button" id="copy" type="button">Copy</button></div>
<ol><li>Run this in a terminal, as yourself and without sudo. It installs into your home folder and adds Kinokoi to your app menu.</li><li>If your system lacks something, it tells you which packages to install.</li></ol>
<details><summary>Which systems work, and how to remove it</summary><p>Any distribution with glibc 2.39 or later, such as Ubuntu 24.04, Debian 13, Fedora 40, Arch and their relatives. You can <a href="/install.sh">read the script</a> first.</p><p>To remove it, keeping your library and settings:<br><code>${COMMAND} -s -- --uninstall</code></p></details>` : '<p class="version">There is no Linux version to download yet. You can <a href="https://github.com/SirVeggie/anime-player#linux">build it yourself</a>.</p>'}</div>
</div>
<p class="after">Kinokoi updates itself from here once it is installed.</p>
${windows?.notes ? `<details class="news"><summary>What’s new in ${windows.version}</summary>${notes(windows.notes)}</details>` : ''}</section>
<footer><span>Kinokoi is free and open source.</span><a href="https://github.com/SirVeggie/anime-player">Source code</a></footer>
</div>`, script, {css: style, images: "data: 'self'"})
}
