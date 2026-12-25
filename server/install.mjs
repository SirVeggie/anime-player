// Served as /install.sh. It installs for one user, and the app updates itself from then on.
export const installer = String.raw`#!/bin/sh
# Installs or updates Kinokoi for the current user:
#   curl -fsSL https://kinokoi.sirveggie.com/install.sh | sh
# Remove it again, keeping your library and settings:
#   curl -fsSL https://kinokoi.sirveggie.com/install.sh | sh -s -- --uninstall
set -eu

main() {
  site=${"$"}{KINOKOI_SITE:-https://kinokoi.sirveggie.com}
  dir=${"$"}{KINOKOI_DIR:-$HOME/.local/lib/kinokoi}
  share=${"$"}{XDG_DATA_HOME:-$HOME/.local/share}
  entry=$share/applications/kinokoi.desktop
  bin=$HOME/.local/bin/kinokoi

  [ "$(id -u)" != 0 ] || fail 'Run this as yourself, not as root or with sudo.'
  if [ "${"$"}{1:-}" = --uninstall ]; then uninstall; return; fi
  [ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || fail 'Kinokoi needs 64-bit x86 Linux.'
  for tool in curl tar xz sha256sum; do
    command -v "$tool" >/dev/null || fail "Install $tool first, then run this again."
  done
  if [ -e "$dir" ] && [ ! -d "$dir/.installed" ] && [ -n "$(ls -A "$dir")" ]; then
    fail "$dir already has something else in it."
  fi

  pending=$dir/_install
  mkdir -p "$dir/.installed"
  rm -rf "$pending"
  mkdir "$pending"
  trap 'rm -rf "$pending"' EXIT
  trap 'exit 1' INT TERM
  curl -fsSL "$site/desktop/linux.txt" -o "$pending/release" || fail 'There is no Linux version to download right now.'
  version=$(head -n 1 "$pending/release")
  say "Installing Kinokoi $version in $dir"

  tail -n +2 "$pending/release" > "$pending/files"
  while read -r sum name url; do
    [ "$(cat "$dir/.installed/$name" 2>/dev/null)" != "$sum" ] || continue
    say "Downloading $name"
    curl -fL --progress-bar "$url" -o "$pending/$name" </dev/null
    echo "$sum  $pending/$name" | sha256sum -c --status || fail "$name arrived damaged. Try again."
    mkdir "$pending/unpacked"
    tar -xJf "$pending/$name" -C "$pending/unpacked"
    # New files replace old ones by name, so a running Kinokoi keeps the ones it has open.
    for item in "$pending/unpacked"/*; do
      target=$dir/$(basename "$item")
      [ ! -d "$target" ] || rm -rf "$target"
      mv -f "$item" "$target"
    done
    rmdir "$pending/unpacked"
    rm "$pending/$name"
    printf %s "$sum" > "$dir/.installed/$name"
  done < "$pending/files"
  printf %s "$version" > "$dir/VERSION.txt"

  mkdir -p "$share/applications" "$(dirname "$bin")"
  ln -sfn "$dir/anime-player" "$bin"
  cat > "$entry" <<END
[Desktop Entry]
Type=Application
Name=Kinokoi
Comment=Browse and play your local anime library
Exec="$dir/anime-player"
Path=$dir
Icon=$dir/kinokoi.png
Terminal=false
Categories=AudioVideo;Video;Player;
StartupWMClass=anime-player
END

  missing=$(LC_ALL=C ldd "$dir/anime-player" 2>&1 | sed -n 's/^[[:space:]]*\(lib[^ ]*\) => not found.*/\1/p' | tr '\n' ' ')
  old=$(LC_ALL=C ldd "$dir/anime-player" 2>&1 | grep -c "version .GLIBC.* not found" || true)
  tools=
  for tool in ffmpeg ffprobe fpcalc; do command -v "$tool" >/dev/null || tools="$tools$tool "; done
  say ''
  if [ "$old" != 0 ]; then
    say 'Your system is too old for this build: it needs glibc 2.39 or later (Ubuntu 24.04, Debian 13, Fedora 40).'
    exit 1
  fi
  if [ -n "$missing$tools" ]; then
    say "Installed. One more step, these are still missing: $missing$tools"
    packages
  else
    say "Done. Open Kinokoi from your app menu$(command -v kinokoi >/dev/null && echo ', or run: kinokoi')."
  fi
}

packages() {
  id=
  [ ! -r /etc/os-release ] || id=$(. /etc/os-release; echo " $ID ${"$"}{ID_LIKE:-} ")
  case $id in
    *' arch '*) say '  sudo pacman -S --needed mpv gtk4 nss alsa-lib at-spi2-core libcups ffmpeg chromaprint';;
    *' debian '*|*' ubuntu '*) say '  sudo apt install libmpv2 libgtk-4-1 libnss3 libasound2t64 libatk-bridge2.0-0t64 libcups2t64 libgbm1 libxcomposite1 libxdamage1 libxrandr2 ffmpeg libchromaprint-tools';;
    *' fedora '*) say '  sudo dnf install mpv-libs gtk4 nss alsa-lib at-spi2-atk cups-libs mesa-libgbm libXcomposite libXdamage libXrandr ffmpeg-free chromaprint-tools';;
    *) say '  Install libmpv 2, GTK 4, NSS, ffmpeg and Chromaprint (fpcalc) with your package manager.';;
  esac
}

uninstall() {
  [ -d "$dir/.installed" ] || fail "Kinokoi isn't installed in $dir."
  rm -rf "$dir" "$entry"
  [ ! -L "$bin" ] || rm "$bin"
  say "Removed. Your library and settings are still in $share/anime-player."
}

say() { printf '%s\n' "$1"; }
fail() { printf '%s\n' "$1" >&2; exit 1; }

# Nothing runs until the whole script has arrived.
main "$@"
`
