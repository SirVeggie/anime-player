# Android UI review

From the repository root with Node 24 and the project dependencies installed,
run `node android/preview/server.mjs`. The server binds to loopback
on port 4196, or on PREVIEW_PORT. Refresh after editing the UI. Restart for server changes.

- http://127.0.0.1:4196/review opens the device and screen picker.
- http://127.0.0.1:4196/ renders the app directly at browser size for Playwright.
- Both accept `?screen=` with home, wide, series, category, episodes, score,
  signedout, data, downloading, settings, player, unplugged, offline, empty, relay, unpaired,
  removed, pair, expired, update or notices.
- Wide thumbnails accept `&art=landscape` or `&art=backdrop`. Omit to see
  the shipped layout. Review links also accept `&device=phone`, `small`
  or `tablet` and `&rotate=1`. The URL describes the starting preset.
- Esc inside the app simulates Android Back. Reload or Reset to discard
  changes. The downloading preset freezes progress for screenshots.
  Start a new download from the episode list for moving progress.

The preview loads the Android UI entry point and provides an in-memory
Native bridge. The PC catalog supplies a small sample of real titles and
cached art at startup if available. Episode lists, progress, folders,
transfers and playback are simulated. No video, update, filesystem or
desktop database API is exposed. Preview files are outside the APK build.

Type-check with `node_modules/.bin/tsc -p android/preview/tsconfig.json`.
