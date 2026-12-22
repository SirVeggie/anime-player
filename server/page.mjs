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
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:#0a0d14;color:#eef1f7;font:16px/1.55 system-ui,sans-serif}
main{width:100%;max-width:400px}
h1{margin:0 0 4px;font-size:32px;letter-spacing:-.02em}
h2{margin:0 0 8px;font-size:17px}
p{margin:0 0 20px;color:#a3adc0}
section{margin:0 0 16px;padding:20px;border-radius:16px;background:#121826}
section p{margin-bottom:16px}
section p:last-child{margin-bottom:0}
a.button{display:block;padding:13px 16px;border-radius:10px;background:#5aa2ff;color:#06101f;text-align:center;font-weight:600;text-decoration:none}
ol{margin:16px 0 0;padding-left:20px;color:#a3adc0}
li{margin:4px 0}
#pair{display:none}
.pairing #pair{display:block}
.pairing #get a.button{background:#223049;color:#eef1f7}
a:focus-visible{outline:3px solid #9cc7ff;outline-offset:2px}
`
const source = text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`
export const CSP = `default-src 'none'; script-src ${source(script)}; style-src ${source(style)}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`

export function page(release) {
  const get = release ? `<p>Version ${release.version}, ${Math.round(release.size / 1e6)} MB</p>
<a class="button" href="/android/latest.apk">Download for Android</a>
<ol><li>Open the downloaded file.</li><li>If Android asks, allow your browser to install apps.</li><li>Tap Install, then open Kinokoi.</li></ol>`
    : '<p>There is no Android version to download yet.</p>'
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Kinokoi</title><style>${style}</style></head><body><main>
<h1>Kinokoi</h1><p>Watch the anime on your PC from your phone or tablet, online or offline.</p>
<section id="pair"><h2>Connect to your PC</h2><p>Already have the app? Open it to finish pairing. If not, get it below, then come back to this page.</p>
<a class="button" id="open" href="#">Open in Kinokoi</a></section>
<section id="get"><h2>Get the app</h2>${get}</section>
</main><script>${script}</script></body></html>`
}
