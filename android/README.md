# Kinokoi for Android

ARM64 app of Kinokoi.
The app ID and data paths keep their original names. Library merges local
folders, drives, private downloads and the PC catalog into one list. Data &
Storage holds transfers, the PC connection and folders. Settings holds
preferences and updates. Tablets show these in a sidebar, phones in a bottom bar.

Add a local folder through Android's picker.
The app reads the selected tree and stores the index and progress in its own
SQLite database. Rescan after adding files. Forgetting a folder releases access
and removes its index entries. It leaves files and progress intact. A move or
rename changes the current folder/path-based episode ID.

## Build on Linux

Install Node and the repository dependencies, JDK 21, the Android SDK with
platform 36, Build Tools 35.0.0, NDK 27.0.12077973, CMake 3.22.1, curl,
unzip and sha256sum. Set JAVA_HOME and ANDROID_HOME. Run from the repo root.

```bash
npm ci
node_modules/.bin/tsc -p android/ui/tsconfig.json
android/gradlew -p android assembleDebug testDebugUnitTest lintDebug
```

With a local environment launcher, prefix the last command with
`.android.local/run`. The output is `android/app/build/outputs/apk/debug/app-debug.apk`.
Add `assembleRelease` for the build to share, see [Release build](#release-build).
The first build downloads the Gradle distribution, dependencies, and the
inputs pinned in [prepare.sh](prepare.sh). The tests use Robolectric for
startup and SQLite over a simulated document provider. They do not execute
the ARM64 decoder.

## Design

Gradle runs Vite and packages trusted UI assets. A WebView above a native
SurfaceView exchanges JSON messages defined in [bridge.ts](ui/bridge.ts).
Only the native layer handles content URIs. The app requests network access for the paired PC and package installation access
for updates. It doesn't need general storage access. The player hands open descriptors to libmpv,
retaining them through teardown. Video frames bypass JavaScript. Cover art
uses a decoded still when available and falls back to initials.

## First device check

1. Install the debug APK on an ARM64 phone or tablet. Put a subtitled MKV and
   another episode in a local subfolder, then choose Add folder in airplane mode.
2. Check embedded fonts and styled subtitles. Switch tracks, double tap either
   side to skip, drag the timeline, rotate, and try Next near the end.
3. Check Playback info for the decoder, dropped frames and A/V offset. Try
   10-bit AVC as well as a normal AVC file. Software decoding can be expected
   for some profiles.
4. Pause, leave the app, restart, and check Continue watching. Confirm the
   folder still opens. Test losing focus, headphones and screen lock.
   After a lock in the first minute, the player still has its place. With Keep playing with
   the screen off, check the sound, the lock screen controls, the picture after unlocking and
   the change to the next episode. Going to another app always pauses.
5. Rescan, then forget a folder and verify that the source files remain.

## Third-party components

The build extracts the native media libraries, including FFmpeg and libmpv,
from [mpv-android's ARM64 release](https://github.com/mpv-android/mpv-android/releases/tag/2026-09-17).
It excludes the upstream app and libplayer JNI wrapper. The client API header
comes from [mpv v0.41.0](https://github.com/mpv-player/mpv/blob/v0.41.0/include/mpv/client.h).
These binaries have their own licensing terms. The FFmpeg libraries report
"GPL version 3 or later" as their license. Settings, Open source notices
([Notices.tsx](ui/Notices.tsx)) names the libraries and links to their source.
Update it together with [prepare.sh](prepare.sh). Before distribution, review the
exact upstream build and its dependencies and what their licenses ask for,
such as offering the corresponding source.

## Release build

`assembleRelease` makes `android/app/build/outputs/apk/release/app-release.apk`.
It isn't debuggable and is signed with the key of the current installs, so it
upgrades them in place and keeps their data. The key is read from
`.android.local/user/debug.keystore`. For another place, set `kinokoi.keystore`
in the ignored `android/local.properties`, with `kinokoi.keystore.password`,
`kinokoi.key.alias` and `kinokoi.key.password` if they differ from the debug
defaults. The build stops when the file is missing. Never replace the key: Android
refuses updates from another signer. Compare both APKs with
`apksigner verify --print-certs`.

`kinokoi.site` in [gradle.properties](gradle.properties) is the public server.
Override it with `-Pkinokoi.site=https://…` for one build. The desktop app has to
use the same one, because the app only accepts pairing links of its own site.

## Updates

The app reads `SITE/android/latest.json` and `SITE/android/latest.apk` as described in
[the phone link contract](../docs/phone-link.md). Redirects aren't followed. Before
installing, it compares the size and SHA-256, the package, the version and the signer.
Check for updates in Settings asks right away. At startup the app checks at most once
a day and only leaves a notice in Library and Settings.

Allow installs from Kinokoi when prompted and repeat the check. Android
asks for confirmation the first time. The app updates itself
through a PackageInstaller session, which Android 12 and later may install
without a prompt. Play Protect can still step in. The app closes to update.
Playback never requires a connection.

## Publishing

Raise both version fields in android/app/build.gradle, commit, and run
`.android.local/run bash android/publish.sh`. It builds and tests the release APK,
checks the signer, uploads it to `SITE` and reads it back. Everyone's app then offers
the update. The upload is signed with `.android.local/updates/publish.key`, which can
publish releases and nothing else. `node android/publish.mjs key` creates it when missing
and prints the public half, which the server accepts after
`kinokoi publisher <public key>`. See [the server](../server/README.md).

## Old private feed

Installs up to 0.6.7 look for updates and the PC library on a private Tailscale
address. Newer builds contain neither that address nor its certificate. The feed is only
needed to bring those installs to a newer version. Until then, increment both version
fields in android/app/build.gradle and run `.android.local/run android/publish-test.sh`
from the main checkout. It builds and tests the debug APK and replaces the feed
under releases/android/feed. Keep the existing debug keystore and TLS files.

Run `node android/test-feed.mjs` from the repository root.
It binds only the Tailscale address in the ignored `.android.local/updates` directory
and serves the PC library to the addresses listed in its `peers` file.
Restart it after changing that file.

## Pairing, streaming and downloads

The desktop app serves the library while it runs. On the PC, open Settings, Device
access and choose Pair a device. Tap Scan QR code in Data & Storage or use the device's
camera app, or copy the link to the device and tap Paste link. The scanner comes from
Google Play services, so the app needs no camera permission. The app shows the PC's name
and asks before it contacts it. A new pairing replaces the old PC.

[Wire.kt](app/src/main/java/dev/anime/player/Wire.kt) and
[PcLink.kt](app/src/main/java/dev/anime/player/PcLink.kt) follow
[the phone link contract](../docs/phone-link.md). The app tries the PC's addresses on
this network for 1.5 seconds, then the relay, and keeps what worked until it fails or
the network changes. It accepts only the certificate from the pairing link. Through
the relay, that TLS session runs inside the relay's own one. A local socket joins the
two, because Android can't reliably nest them directly.

The pairing is in the app's no-backup folder. A key in the Android Keystore encrypts
the token. The link, its code and the token never reach the WebView or the logs.
When the PC removes the device, the app says so and has to pair again. Unpair on
the device only forgets the PC. Remove the device on the PC as well.
Without a pairing, everything local keeps working.

Library shows PC series beside local ones. All shows everything, Local shows
copies on this device or its drives, and PC shows items with a PC copy. Hide
unavailable leaves only local episodes that can play now. The download button
beside an episode queues that file. Download on the series page picks a
destination and several episodes.

Tap an episode to play a connected copy first. When only the paired PC has a
playable copy, **Stream** reads verified chunks over the LAN or relay. Seeking
does not require downloading the whole episode. **Download & play** saves the
original to the series destination while you watch. You can also tap the row
of an episode already downloading. A download reuses verified original chunks
and fetches gaps. After it succeeds, the original cache entries are released
once playback can read directly from the saved copy. Automatic playback continues between streams, but stops
before switching from local playback to the network.

Under **Settings → Streaming**, choose Original (default), 720p or 480p.
Reduced qualities require the updated desktop app with FFmpeg, FFprobe and
libx264. They use H.264, stereo AAC when audio is present, and the first
embedded subtitle track when convertible to text. Original keeps every track.
A complete original cache takes precedence over conversion. Downloads always
use original quality.

The private stream cache has its own 8 GiB default limit. A stream fills the
cache while the player is open, including while paused. **Preload next episode**
is off by default. Turning it on can consume mobile data even when the current
video is local. Preloads use available cache capacity and never enter the
permanent download queue. Temporary encodes expire after 24 hours or a quality
change. At the limit temporary entries go first, then original chunks in
insertion order. Cache writes respect the free-space reserve for app storage.
A fully cached episode plays offline while its PC catalog entry is available.
Streamed episodes keep their resume position on Android. Use **Sync progress**
in a storage folder to exchange progress and categories for its exported
episodes with other devices using the same drive.

The last catalog is saved, so PC entries stay listed while the PC
is away. The app refreshes it at startup and with Refresh. An episode
downloaded from the PC resumes from the PC position when the device has none
of its own. Keep the app open during transfers. Add more episodes while
downloading, or pause from the status bar or Data & Storage.
After restarting the app, select incomplete episodes again. The app verifies each 8 MiB chunk
with SHA-256 over the pinned TLS connection before writing it. Partial files
resume on either route. A changed
file gets a different identifier, so its partial copy must be removed
manually. Pending queue selections do not survive app restarts.

Downloads go to private app storage or any folder added under Data & Storage,
including SD cards and USB drives. Pick a default there or another folder per
download. A series otherwise stays on the drive it is already on. Folders get
one subfolder per series in the [portable format](../docs/portable-format.md),
readable on another device without the PC. External subtitle files are not
downloaded yet. A missing drive stops its downloads and is never replaced by
internal storage. Partial files stay on the drive and resume on request.

Each location has a budget (zero means unlimited) and a minimum free space
(1 GiB by default) shared by folders on the same drive. Limits stop
transfers without automatically deleting files. All selects every episode
missing from the destination. Remaining starts at the current episode.

Plugging in a known drive rescans its folders. Unplugging keeps its episodes
listed as not connected, with their progress and covers. Use the trash button inside an episode row to remove one file.
For an imported video, the app requests write access to the same folder
on first use. Granting access does not delete anything. Confirming Delete
file deletes the original through the document provider, which may also
affect synced copies. The app preserves progress and external subtitles.

Completed files appear in Library and are playable offline. Data & Storage
lists private PC downloads, including incomplete copies. Removing one keeps
progress and never deletes the PC original or an imported SAF file.
Use **Move** beside a series or expand it to move one episode. Choose a writable
folder already added on a USB drive or SD card. Only complete downloads move.
Keep the app open and the drive connected. Each video is read back and checked
against the private copy before that copy is removed. Stopping leaves completed
moves on the drive. Choose Move again to continue with the remaining videos.
Uninstalling or clearing app data removes private downloads. Embedded
tracks travel with the video. External subtitle files are not copied.
The server reads only indexed, present video files under registered roots.
Uploads and watch-progress sync are not supported.

Run `node --test android/*.test.mjs` to check the HTTP routes against a
temporary SQLite database and media fixtures, and the episode selection rules.
The Gradle unit tests run the link against a local TLS server and a small relay,
once with Conscrypt and once with the JDK's TLS. With Node on the path they also run it through
the real relay in `server`, on a local port.

## Series settings and PC actions

The top-right menu on a series page offers manual detection, marker refresh and storage controls. Previously downloaded files
get markers on the next PC refresh. Imported videos match by unique filename.
Gold indicates an opening and purple indicates an ending. The player's auto-skip
toggle (off by default) applies to every series. It fires once
per kind per playback so seeking back lets you watch a skipped sequence.
With it off, a skip button shows for five seconds when an opening or ending
starts, then only while the controls are visible.

Slides on the video that start within 40 px of a screen edge are ignored, since
they are usually meant for the phone (back, home, notifications). Taps and holds
still work there.

Holding a finger near the right or left edge of the video plays or rewinds at 2×
until it lifts. Sliding it up or down meanwhile steps through 0.5×, 1×, 1.5×, 2×,
3×, 4× and 8×. About half of that fits on the screen, so 8× takes a hold that
starts near the bottom.

**Score** beside the category shows the series' AniList score and changes it. The PC does this
with its own AniList login, so it has to be on, logged in and have the series linked.
The login never reaches the device. Deleting a series is separate and doesn't touch the
score. Tapping the cover or the title of a linked series opens it on AniList.

Every paired device can start detection and move PC videos to Trash.

Build the Linux worker from the repo root with `bash android/build-detector.sh`
using the desktop Rust and CEF build environment. The feed runs one detector
at a time using local ffmpeg, ffprobe and fpcalc. The worker uses the PC
database and fingerprint cache even when the desktop UI is closed. Avoid
running desktop detection on the same series simultaneously. At least two
episodes are required. If the Android app closes, refresh from PC after the
job finishes to retrieve its markers for offline use.

Remove from device deletes downloaded and imported videos for the selected
series after confirmation. Delete series additionally confirms a versioned
list of PC episodes and moves those videos to Linux Trash using gio. There
is no permanent-delete fallback on PC. A failed or partial PC operation keeps
device files. Check Trash and refresh the library if the connection drops
during confirmation. Device originals may be permanently deleted by Android.
The actions do not delete sidecars or folders.

## Categories and artwork

Refresh the library to pull category names, ordering, assignments
and poster references. The device caches artwork as it is viewed and preloads
covers for local matches. Library reads the cache offline, falling back to
video frames. Matches prefer the series title, then an unambiguous exact
filename. On a series page, tap the category to override it locally or
return to Automatic. Category overrides do not change the PC database.

The PC serves artwork only to paired devices. It uses
cached custom thumbnails, AniList covers and first-episode thumbnails in
that order. The Linux cache keys use Rust's DefaultHasher. The publish
script builds the lookup utility with rustc. To rebuild just that utility,
run `rustc android/thumbnail-keys.rs -o .android.local/updates/thumbnail-keys`.
The original /pc/library endpoint remains available for version 0.3.0.
