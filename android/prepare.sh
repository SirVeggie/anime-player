#!/usr/bin/env bash
# Only native dependencies are extracted. Never install or run the upstream app.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p vendor/arm64-v8a
fetch() {
  if ! echo "$2  $1" | sha256sum --check --status 2>/dev/null; then
    curl -fsSL --retry 3 "$3" -o "$1.part"
    echo "$2  $1.part" | sha256sum --check
    mv "$1.part" "$1"
  fi
}
fetch vendor/engine.apk 0b0e0a534dd6b8d2b117f06952e0600064ad97702e48bff02543e3e32107803d \
  https://github.com/mpv-android/mpv-android/releases/download/2026-09-17/app-default-arm64-v8a-release.apk
fetch vendor/client.h 3c073236a09cb456c6e80587d5523c8771c32fb22ca014e0f99cc3d43905b75c \
  https://raw.githubusercontent.com/mpv-player/mpv/v0.41.0/include/mpv/client.h
unzip -joq vendor/engine.apk 'lib/arm64-v8a/*.so' -x '*/libplayer.so' -d vendor/arm64-v8a
