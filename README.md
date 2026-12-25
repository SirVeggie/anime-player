# Anime Player

Anime Player is a Windows and Linux desktop app for browsing and playing a local video library, with an Android app (Kinokoi) that can watch and download from it. It scans root folders recursively, groups matching filenames into titles and episodes, tracks local watch progress, and plays files through in-process **libmpv** so the UI and video behave like one app window.

![Home screen](assets/screenshots/homescreen.png)
![Category view](assets/screenshots/category.png)
![Episode view](assets/screenshots/episodes.png)
![Player](assets/screenshots/player.png)

## Install and update

These steps are for the pre-built Windows release. There is no pre-built Linux release yet. To build from source, see [Development: setup](#development-setup) below.

### First-time install

1. Open [GitHub Releases](https://github.com/SirVeggie/anime-player/releases).
2. Download the **versioned zip** `AnimePlayer-vX.X.zip`.
   - The zip includes `anime-player.exe`, `libmpv-2.dll`, `ffmpeg.exe`, `ffprobe.exe`, `fpcalc.exe`, `update.bat`, and `_update.ps1`. You may delete the bundled ffmpeg/Chromaprint tools if you already have them on PATH (scrub thumbnails and OP/ED detection will use those instead).
3. Extract the folder anywhere you like (the app is portable) and run `anime-player.exe`.
4. Your library database and settings are stored in `data/` next to the executable, so you can move the whole folder later.

WebView2 is required; it is already installed on most current Windows 10/11 systems.

### Updating

From the app: Settings → **Updates** → **Update**, then **Restart now**. The app downloads only files whose contents changed (large tools such as `libmpv-2.dll` and ffmpeg are skipped when they already match). Startup can also notify you when a newer release is available.

Or, with the app closed:

1. In the same folder as `anime-player.exe`, double-click **`update.bat`**.
   - Do not run `_update.ps1` directly; it is only used by `update.bat`.
2. The script uses the same GitHub `manifest.json` and downloads only changed files.

Download the **full zip** again when you are installing on a new PC.

## Features

- Local library scanner with editable categories, missing-file diagnostics, and regex-based filename detection rules.
- In-process libmpv playback for common containers/codecs including MKV, MP4, HEVC, AV1, FLAC/Opus audio, ASS subtitles, and more.
- Custom player controls for play/pause, seeking, audio/subtitle track selection, aspect fit, fullscreen, and episode navigation.
- Continue Watching, search, bulk category editing, bulk filename replacement, local progress tracking, and optional AniList linking/progress sync.
- Portable local data beside the app executable in `data/anime-player.db`.

Supported video extensions: `mkv`, `mp4`, `m4v`, `mov`, `avi`, `wmv`, `flv`, `webm`, `ts`, `m2ts`, `mts`, `ogv`, `ogm`, `vob`, `3gp`, `rm`, `rmvb`, `mpg`, `mpeg`.

## Basic Usage

1. Open Settings and add one or more root folders.
2. Rescan the library.
3. Open a category, pick a title, then choose an episode to play.
4. Adjust categories, detection rules, bulk edits, and cleanup from Settings/Bulk Edit as needed.

The default detection rules cover common fansub-style names, simple `Title - 01` names, and generic video filenames. Detection rules are evaluated by priority, highest first:

- `Fansub`, priority `10`
- `Fansub (no ep)`, priority `9`
- `Simple`, priority `5`
- `Simple (no ep)`, priority `4`
- `Generic`, priority `0`

## AniList

AniList support is optional. The app includes a default AniList OAuth client ID (`40455`), so most users can open Settings and press **Login with AniList** without changing anything.

If you want to use your own AniList API client, enter its client ID in Settings. Configure the AniList app redirect URL as:

```text
anime-player://anilist-auth
```

After login, you can link local titles to AniList entries, import watched progress, sync completed episodes, and adjust AniList scores from the title page.

## Device access

The Android app can watch and download this PC's library. Open Settings, turn on **Let paired devices use this library**, press **Pair a device** and scan the code in Kinokoi on your phone or tablet, or with its camera. Nothing else has to be installed.

- It is off by default and only works while Kinokoi is running, so consider closing into the tray and launching at startup.
- On Linux, a firewall may block your devices. With ufw, allow your own network: `sudo ufw allow from 192.168.1.0/24 to any port 47630 proto tcp` (use your network's range and the port shown under Device access).
- Windows may ask whether Kinokoi can use the network. Allow private networks.
- Each device can be removed at any time. Paired devices can also move videos to this PC's trash and start OP/ED detection, so only pair your own.
- With an invite, devices can also connect away from home. Open the invite link on the PC, or paste it under **From anywhere**. Devices you paired earlier switch over the next time they connect at home. The connection stays encrypted between the device and the PC.

## Keybindings

Global:

- `F11`: Toggle app fullscreen, unless typing in a text field.
- `Ctrl+F`: Open/focus Search.
- `Esc`: Go back from any page.
- `Arrow keys`: Move focus through category/title card grids.

Episode page:

- `Q`: Quick play the current title. It resumes the most recently played episode, advances to the next unwatched episode if that one is watched, or starts the first unwatched episode.

Player:

- Right click: Play/pause.
- Single left click and drag on the video: Drag the window.
- Double left click on the video: Toggle fullscreen.
- `Space`: Play/pause.
- `ArrowLeft` / `ArrowRight`: Seek backward/forward 5 seconds.
- `Ctrl+ArrowLeft` / `Ctrl+ArrowRight`: Previous/next episode.
- `Numpad4` / `Numpad6`: Seek backward/forward 28 seconds.
- `Numpad7` / `Numpad9`: Seek backward/forward 85 seconds.
- `W` / `S` / mouse wheel: Raise/lower volume.
- `M`: Toggle mute.
- `F`: Toggle fullscreen.
- `F11`: Toggle app fullscreen.
- `C`: Show player controls.
- `Q`: Toggle between video player and episode view.

libmpv keyboard input is also enabled in the player area, so standard mpv bindings may work in addition to the custom shortcuts above.

## Development: setup

These steps are for building Anime Player from source, not for installing a release download. Windows and Linux build from the same branch. For the Android app, see `android/`.

### Windows

Prerequisites:

1. Node.js 18+.
2. Rust stable from <https://rustup.rs>.
3. Microsoft Visual Studio C++ Build Tools with the Desktop development with C++ workload.
4. WebView2 Runtime, which is preinstalled on current Windows 10/11 installs.
5. `7z` on PATH for the mpv setup script.

Install dependencies and download the local libmpv artifacts:

```powershell
npm install
npm run setup:mpv
npm run setup:ffmpeg
npm run setup:chromaprint
```

You do not need a separate `mpv.exe` install. The setup script downloads `libmpv-2.dll` and `mpv.lib` into `src-tauri/libs/mpv/`; these generated files are intentionally not committed.

Scrub-preview thumbnails use `ffmpeg.exe` and `ffprobe.exe` from `npm run setup:ffmpeg` (stored under `src-tauri/libs/ffmpeg/`, also gitignored). OP/ED detection uses Chromaprint `fpcalc.exe` from `npm run setup:chromaprint` (stored under `src-tauri/libs/chromaprint/`). Portable releases ship these tools beside the exe; you can remove them and rely on PATH instead.

### Linux

Prerequisites:

1. Node.js 18+ and Rust stable.
2. A C++ compiler, CMake and Ninja, for the Chromium (CEF) wrapper.
3. libmpv with its development files (`mpv.pc`), and GTK 4.
4. `ffmpeg`, `ffprobe` and Chromaprint's `fpcalc` on PATH for thumbnails and OP/ED detection.

On Arch: `sudo pacman -S --needed nodejs npm rust base-devel cmake ninja mpv gtk4 ffmpeg chromaprint`

```bash
npm install
npm run build
cargo build --manifest-path src-tauri/Cargo.toml --release --features tauri/custom-protocol
CEF_PATH="$PWD/$(find src-tauri/target -type d -name cef_linux_x86_64 | head -n1)" scripts/linux-cef-run.sh
```

The first build downloads CEF. The app needs CEF's files beside it, and the last command puts them into `src-tauri/target/cef-run/` and starts it from there.

## Development: run and release builds (Windows)

```powershell
npm run tauri dev
```

The first Rust build can take a few minutes. Later dev runs are much faster.

To build an installer:

```powershell
npm run tauri build
```

To build and package the portable release folder/zip (includes `update.bat` for end users):

```powershell
npm run release
```

For a local-only portable build from the latest code (no git tag, zip, or publish artifacts):

```powershell
npm run portable
```

Output goes to `releases/dev/` (`anime-player.exe`, `libmpv-2.dll`, `ffmpeg.exe`, `ffprobe.exe`, `fpcalc.exe`, `update.bat`, `_update.ps1`).

When publishing a GitHub release, attach the versioned zip and `manifest.json`. Unchanged large binaries are uploaded once to the shared `binaries` prerelease under hash-named files.

### Publishing to GitHub

We use a local build + `gh` CLI workflow to publish releases.

**Prerequisites:**
1. Install the [GitHub CLI (`gh`)](https://cli.github.com/).
2. Authenticate: `gh auth login` with `repo` scope.

**Release Workflow (for Agents/Maintainers):**
1. **Build:** Run `npm run release` to build the app and generate the versioned artifacts (`zip`, `manifest.json`) in the `releases/` directory. This also creates a local git tag.
2. **Draft Notes:** Run `npm run release:notes` to generate a draft markdown file (`releases/NOTES-vX.Y.md`) from recent git commits.
3. **Polish Notes:** Open the generated `NOTES-vX.Y.md` file and rewrite the bullet points into user-facing language (group fixes, remove noise).
4. **Publish:** Run `npm run release:publish`. This will push the tag to origin, create the GitHub release using your notes, upload the zip and manifest, and add any new hash-named files to the `binaries` prerelease.

*Note for Agents: If you are instructed to create a release, follow the above 4 steps. After running `release:notes`, present the draft to the user or polish the notes file before running `release:publish`.*

## Acknowledgements

Special thanks to [FengZeng/soia](https://github.com/FengZeng/soia) and its author for providing a very helpful reference while working through the Tauri + libmpv integration.

## Development notes

The frontend is React + TypeScript under `src/`. The backend is Rust/Tauri under `src-tauri/`. Playback is handled by libmpv loaded in the Tauri process and rendered into the main window, on Windows via DirectComposition behind WebView2 and on Linux via OpenGL under offscreen CEF. Code for one system sits behind `cfg(windows)` or `cfg(target_os = "linux")`, and `tauri.windows.conf.json` and `tauri.linux.conf.json` hold what differs in the app's config. See `CONTEXT.md` for the detailed architecture notes.

Useful checks:

```powershell
npx tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml
```
