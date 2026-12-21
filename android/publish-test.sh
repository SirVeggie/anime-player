#!/bin/bash
# From the repository root with .android.local/run
set -euo pipefail
test -s .android.local/updates/cert.pem
test -s .android.local/updates/url
rustc android/thumbnail-keys.rs -o .android.local/updates/thumbnail-keys
node --test android/pc-library.test.mjs
node_modules/.bin/tsc -p android/ui/tsconfig.json
android/gradlew -p android assembleDebug testDebugUnitTest
apk=android/app/build/outputs/apk/debug/app-debug.apk
apksigner verify "$apk"
python3 - "$apk" <<'PY'
from pathlib import Path
import hashlib, json, os, re, sys
apk = Path(sys.argv[1])
meta = json.loads(apk.with_name('output-metadata.json').read_text())
assert meta['applicationId'] == 'dev.anime.player'
entry, = meta['elements']
version, code = entry['versionName'], entry['versionCode']
assert re.fullmatch(r'[0-9.]+',version)
feed = Path('releases/android/feed')
feed.mkdir(parents=True, exist_ok=True)
manifest = feed/'latest.json'
if manifest.exists() and json.loads(manifest.read_text())['code'] >= code:
    sys.exit('Increment versionCode and versionName before publishing another test build.')
data = apk.read_bytes()
assert 0 < len(data) <= 128*1024*1024
info = dict(version=version, code=code, size=len(data), sha256=hashlib.sha256(data).hexdigest())
archive = feed.parent/f'AnimePlayer-{version}-arm64-debug.apk'
archive.write_bytes(data)
(feed/'apk.tmp').write_bytes(data)
(feed/'manifest.tmp').write_text(json.dumps(info))
os.replace(feed/'apk.tmp', feed/'latest.apk')
os.replace(feed/'manifest.tmp', manifest)
print(archive, info)
PY
