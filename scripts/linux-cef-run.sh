#!/bin/sh
# Linux dev helper: puts a built anime-player binary into src-tauri/target/cef-run/ beside
# the CEF runtime files (symlinked from $CEF_PATH) and starts it from there.
# Usage: CEF_PATH=<extracted cef_linux_x86_64 dir> scripts/linux-cef-run.sh [debug|release]
set -e
cd "$(dirname "$0")/../src-tauri"
: "${CEF_PATH:?set CEF_PATH to the extracted cef_linux_x86_64 directory}"
profile="${1:-release}"
run=target/cef-run
mkdir -p "$run"
for f in chrome_100_percent.pak chrome_200_percent.pak chrome-sandbox icudtl.dat libcef.so libvk_swiftshader.so \
         libvulkan.so.1 locales resources.pak v8_context_snapshot.bin vk_swiftshader_icd.json; do
  ln -sfn "$CEF_PATH/$f" "$run/$f"
done
cp "target/$profile/anime-player" "$run/"
cd "$run"
exec ./anime-player
