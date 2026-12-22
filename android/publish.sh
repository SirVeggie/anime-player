#!/bin/bash
# Builds, tests and publishes a release for everyone. From the repository root:
#   .android.local/run bash android/publish.sh
set -euo pipefail
test -s .android.local/updates/publish.key || { echo 'No publish key on this PC. See android/README.md.'; exit 1; }
test -z "$(git status --porcelain --untracked-files=no)" || { echo 'Commit your changes first.'; exit 1; }
node --test android/*.test.mjs
node_modules/.bin/tsc -p android/ui/tsconfig.json
android/gradlew -p android assembleRelease testDebugUnitTest
apk=android/app/build/outputs/apk/release/app-release.apk
# Every install so far has this signer. Another one could never update them.
apksigner verify --print-certs "$apk" | grep -q 'SHA-256 digest: 7a014e73' || { echo 'Wrong signing key.'; exit 1; }
version=$(node -p "JSON.parse(fs.readFileSync('$(dirname "$apk")/output-metadata.json')).elements[0].versionName")
node android/publish.mjs "$apk" --check
mkdir -p releases/android
cp "$apk" "releases/android/Kinokoi-$version-arm64.apk"
node android/publish.mjs "$apk"
