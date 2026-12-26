#!/bin/bash
# Builds the Linux app and packs what install.sh and the app's updater download:
#   npm run release:linux
# It runs on systems with at least this PC's glibc symbols, see the check below.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(git describe --tags --exact-match --match 'v*') || { echo 'Tag this commit first, like v1.25.'; exit 1; }
out=releases/linux-$version
# A folder of its own, since the flags below would rebuild everything in the usual one each time.
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$PWD/src-tauri/target/publish}
target=$CARGO_TARGET_DIR
# Keeps this PC's folder names out of the program.
export RUSTFLAGS="--remap-path-prefix=$HOME=/build --remap-path-prefix=$PWD=/src"
export CFLAGS="-ffile-prefix-map=$PWD=/src -ffile-prefix-map=$HOME=/build"
export CXXFLAGS=$CFLAGS
npm run build
cargo build --manifest-path src-tauri/Cargo.toml --release --features tauri/custom-protocol --locked
: "${CEF_PATH:=$(find "$target/release" src-tauri/target/{release,debug} -type d -name cef_linux_x86_64 2>/dev/null | head -n 1 | xargs -r realpath)}"
needs=$(objdump -T "$target/release/kinokoi" | grep -o 'GLIBC_[0-9.]*' | sort -Vu | tail -n 1)
[ "$(printf '%s\nGLIBC_2.39\n' "$needs" | sort -V | tail -n 1)" = GLIBC_2.39 ] || { echo "This build needs $needs. install.sh promises 2.39."; exit 1; }

rm -rf "$out"
mkdir -p "$out/app" "$out/runtime"
install -m 755 "$target/release/kinokoi" "$out/app/"
# What v1.25 restarts after an update, and what its app menu entry opens.
ln -s kinokoi "$out/app/anime-player"
install -m 644 src-tauri/icons/icon.png "$out/app/kinokoi.png"
for f in chrome_100_percent.pak chrome_200_percent.pak chrome-sandbox icudtl.dat libcef.so libvk_swiftshader.so \
         libvulkan.so.1 locales resources.pak v8_context_snapshot.bin vk_swiftshader_icd.json; do
  cp -rL "$CEF_PATH/$f" "$out/runtime/"
done
strip "$out/app/kinokoi" "$out/runtime/"*.so*
chmod -R u=rwX,go=rX "$out/runtime"
# The same Chromium always gives the same archive, so an update only downloads it when it changed.
pack() {
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$out/$1" -cf - $(ls "$out/$1") | xz -T0 --block-size=32MiB -6 > "$out/$1.tar.xz"
  rm -rf "${out:?}/$1"
}
pack app & pack runtime & wait
ls -l "$out"
