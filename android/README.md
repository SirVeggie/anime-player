# Anime Player for Android

Private ARM64 playback prototype. Open a local folder through Android's picker.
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
The first build downloads the Gradle distribution, dependencies, and the
inputs pinned in [prepare.sh](prepare.sh). The tests use Robolectric for
startup and SQLite over a simulated document provider. They do not execute
the ARM64 decoder.

## Design

Gradle runs Vite and packages trusted UI assets. A WebView above a native
SurfaceView exchanges JSON messages defined in [bridge.ts](ui/bridge.ts).
Only the native layer handles content URIs. The manifest requests no network
or general storage permission. The player hands open descriptors to libmpv,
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
5. Rescan, then forget a folder and verify that the source files remain.

## Third-party components

The build extracts the native media libraries, including FFmpeg and libmpv,
from [mpv-android's ARM64 release](https://github.com/mpv-android/mpv-android/releases/tag/2026-09-17).
It excludes the upstream app and libplayer JNI wrapper. The client API header
comes from [mpv v0.41.0](https://github.com/mpv-player/mpv/blob/v0.41.0/include/mpv/client.h).
These binaries have their own licensing terms. This build is for private
device tests. Before distribution, review the exact upstream build and its
dependencies, prepare notices and corresponding source, and set up release signing.
