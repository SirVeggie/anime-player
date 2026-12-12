#!/bin/sh
# Creates run/: the CEF runtime files (symlinked from $CEF_PATH) beside a copy of the built binary.
cd "$(dirname "$0")" || exit 1
: "${CEF_PATH:?set CEF_PATH to the extracted cef_linux_x86_64 directory}"
mkdir -p run
for f in chrome_100_percent.pak chrome_200_percent.pak chrome-sandbox icudtl.dat libcef.so libvk_swiftshader.so \
         libvulkan.so.1 locales resources.pak v8_context_snapshot.bin vk_swiftshader_icd.json; do
  ln -sfn "$CEF_PATH/$f" "run/$f"
done
cp target/release/osr-mpv-spike run/
