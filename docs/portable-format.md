# Portable library format, version 1

The on-disk contract shared by Android downloads and the desktop Export.
Both writers must pass [the shared cases](portable-format/cases.json).
[example.series.json](portable-format/example.series.json) is a complete manifest.

```text
Anime/                          the folder the user picked
  Kusuriya no Hitorigoto S2/    one folder per series
    .series.json                manifest
    .cover.jpg                  optional
    Kusuriya - 49.mkv           original filename
    Kusuriya - 49.en.ass        matched by filename, as before
```

## Identities

| Field | Value | Why |
|---|---|---|
| `seriesId` | `<library id>:<anime row id>` | Survives renames and AniList changes. The library id is a random UUID in `library-id` beside the PC database. Row ids are never reused. |
| `episodeId` | `<seriesId>#<raw number>`, or `<seriesId>#~<file stem>` without a number or when several PC files in the series share it. Readers use the stored value | One logical episode. Copies and releases of it share watch progress. |
| `sha256` | Digest of the complete file | Identifies the exact video. Computed while copying, so no extra pass. |
| `source` | The PC's current file version id | A hint for matching the PC catalog. It changes when the PC file is touched. Never an identity. |

Numbers are raw file numbers. Readers subtract `episodeOffset` once for display.

## Names

`folder(title)` and `file(name)` apply the same cleaning.

1. Normalize to NFC. Replace each run of control characters or `< > : " / \ | ? *` with one `_`.
2. Trim whitespace at both ends, dots at the start, and dots or spaces at the end.
3. Limit to 200 UTF-8 bytes without splitting a character. Files keep their extension.
4. Prefix `_` if the part before the first dot is a Windows device name. Use `Untitled` if nothing is left.

**Series folder.** Use the folder whose manifest has the same `seriesId`, whatever
its name. Otherwise use a folder with the clean name that has no manifest. Otherwise
create one, adding ` (xxxxxx)` if the name is taken, from the first six hex digits of
SHA-256 of `seriesId`. Names compare case-insensitively after NFC.

**File.** A file with the same name and size in the series folder is already there.
A file with the same name and another size is a different release: keep both and add
` [xxxxxx]` before the new file's extension, from SHA-256 of its `source`.
Never overwrite a video.

## Writing

- Copy into `.<16 hex digits of SHA-256 of source>.part` in the series folder, then rename.
  Scanners skip names starting with a dot. A partial resumes on any device.
- Update the manifest after the video has its final name. Write `.series.tmp`, delete
  `.series.json`, rename. A reader without `.series.json` falls back to `.series.tmp`.
- Keep entries and fields you don't know. Replace only the entry with the same `file`.

## Reading

- Manifests describe files. They never authorize deleting, running, fetching or
  opening anything outside their own folder. Ignore entries whose `file` has a slash.
- Ignore a manifest over 2 MiB, one that doesn't parse, or one with a higher `version`,
  and scan by filename instead. Drop segments with invalid times.
- An entry without a file means nothing. A file without an entry still plays.
- Copy the cover to local storage so it stays visible with the drive unplugged.

## Offline progress

For a personal drive, choose **Sync progress** beside the desktop export destination
and on Android under **Data & Storage** in the expanded folder. Select the same
library root on both. Sync after exporting, on arrival and before disconnecting.
This exchanges playback and categories for exported episodes. It does not copy
video or submit anything to AniList. Keep device clocks in sync.

The root file `.kinokoi-progress.json` contains version 1, an `episodes` object
keyed by episode ID and a `categories` object keyed by series ID. Episode values
hold position and duration in seconds, watched (boolean) and updated (Unix
milliseconds). Category values hold name and updated. The newest change wins
independently for each entry, including rewinds and explicit resets. An absent
entry makes no change. Re-exporting never replaces this file. Readers fall back
to `.kinokoi-progress.tmp` when the final file is absent. The limit is 16 MiB.
