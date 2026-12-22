# Migrations

Schema and persisted-data changes. Additive SQLite updates run at startup
from `ensure_schema_updates` in `src-tauri/src/db.rs`. There is no old-data
rewrite unless a change below says so.

## Phone access

- **What changed:** New `phone_devices` table with one row per paired phone: a
  random id, its name, the SHA-256 of its token, whether it may manage files, and
  Unix times for pairing and last use. New `settings` keys `phone_access_enabled`
  and `phone_access_port`.
- **Why:** The desktop app serves paired phones itself, see `docs/phone-link.md`.
- **Affected versions:** Existing installs start with no paired phones and the
  feature off. No data conversion. Phones allowed by the separate Node service
  pair again.
- **Outside the database:** `phone/identity.pem` in the data folder is the
  certificate phones pin, and `phone/relay.json` the relay account. Both hold a
  secret and are readable by the current user only. Deleting the certificate
  makes every phone pair again.
- **Where:** `CREATE TABLE IF NOT EXISTS` in `ensure_schema_updates`
  (`src-tauri/src/db.rs`). Read and written in `src-tauri/src/phone/`.
- **Verify:** Pair a phone, restart the app, and open the library on the phone
  without pairing again.
- **When to remove:** Keep the `CREATE TABLE IF NOT EXISTS` statement; it is the
  schema definition for new and existing databases.

## Audio / subtitle track preferences

- **What changed:** New `anime_track_prefs` and `episode_track_prefs` tables
  store the last explicit audio/subtitle choice. Episode rows are overrides;
  the anime row is the latest choice used for episodes without an override.
- **Why:** Track menus previously only changed the current mpv session.
  Returning to an episode or advancing to the next one forgot the selection.
- **Affected versions:** Existing installs have no prior track data. Tables
  are empty until the user picks tracks. No data conversion.
- **Where:** `CREATE TABLE IF NOT EXISTS` in `ensure_schema_updates`
  (`src-tauri/src/db.rs`). Read/write and matching live in
  `src-tauri/src/track_prefs.rs`.
- **Verify:** Pick audio/subs on episode 1, reopen it (same tracks), open
  episode 2 (closest match). Change episode 2 only; episode 1 still has its
  own choice. `J` / `#` after load should persist on leave / next episode.
- **When to remove:** Keep the `CREATE TABLE IF NOT EXISTS` statements; they
  are the schema definition for new and existing databases.
- **Semantics (2026-09):** `subtitle_off` is only an explicit user Off.
  A snapshot with no selected subtitle is **not** Off; apply uses mpv
  `sid=auto` when there is no subtitle identity. Rows already saved with
  `subtitle_off = 1` (including false Offs from the first implementation)
  keep applying Off until the user picks a subtitle again.
