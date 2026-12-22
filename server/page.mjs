import { createHash } from 'node:crypto'

// The payload stays in the browser. It is checked and handed to the app, nothing else.
const script = `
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
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:20px 16px;background:radial-gradient(90% 60% at 50% 0,#15233d,transparent) no-repeat #0a0d14;color:#eef1f7;font:16px/1.5 system-ui,sans-serif}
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
export const CSP = `default-src 'none'; script-src ${source(script)}; style-src ${source(style)}; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`

export function page(release) {
  const get = release ? `<p>Version ${release.version}, ${Math.round(release.size / 1e6)} MB</p>
<a class="button" href="/android/latest.apk">Download for Android</a>
<ol><li>Open the downloaded file.</li><li>If Android asks, allow your browser to install apps.</li><li>Tap Install, then open Kinokoi.</li></ol>`
    : '<p>There is no Android version to download yet.</p>'
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="theme-color" content="#0a0d14"><title>Kinokoi</title><link rel="icon" href="${icon}"><style>${style}</style></head><body><main>
<header><img src="${icon}" alt=""><h1>Kinokoi</h1><p>Watch the anime on your PC from your phone or tablet, online or offline.</p></header>
<section id="pair"><h2>Connect to your PC</h2><p>Already have the app? Open it to finish pairing. If not, get it below, then come back to this page.</p>
<a class="button" id="open" href="#">Open in Kinokoi</a></section>
<section id="get"><h2>Get the app</h2>${get}</section>
</main><script>${script}</script></body></html>`
}
