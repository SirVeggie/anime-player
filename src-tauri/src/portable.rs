//! Names and identities of the portable library format, shared with Android and the phone feed.
//! docs/portable-format.md is the contract. android/pc-library.mjs must produce the same ids.

use std::fs::{self, Metadata, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub const VERSION: u64 = 1;
pub const MANIFEST: &str = ".series.json";
pub const STAGED: &str = ".series.tmp";
pub const COVER: &str = ".cover.jpg";
pub const COVER_STAGED: &str = ".cover.tmp";
pub const MAX_MANIFEST: u64 = 2 * 1024 * 1024;
pub const MAX_COVER: u64 = 4 * 1024 * 1024;
const MAX_NAME: usize = 200;

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

fn nfc(text: &str) -> String {
    icu_normalizer::ComposingNormalizerBorrowed::new_nfc().normalize(text).into_owned()
}

/// Whether a drive that ignores case would treat both names as one.
pub fn same(a: &str, b: &str) -> bool {
    nfc(a).to_lowercase() == nfc(b).to_lowercase()
}

pub fn folder(title: &str) -> String {
    clean(title, "")
}

pub fn file(name: &str) -> String {
    let (stem, extension) = split(name);
    clean(stem, extension)
}

/// The extension keeps its dot. A leading dot doesn't start one.
fn split(name: &str) -> (&str, &str) {
    name.split_at(name.rfind('.').filter(|&at| at > 0).unwrap_or(name.len()))
}

fn safe(text: &str) -> String {
    let mut out = String::new();
    let mut replaced = false;
    for c in nfc(text).chars() {
        let bad = c < ' ' || c == '\u{7f}' || "<>:\"/\\|?*".contains(c);
        if !bad {
            out.push(c);
        } else if !replaced {
            out.push('_');
        }
        replaced = bad;
    }
    out
}

fn clean(stem: &str, extension: &str) -> String {
    let end = safe(extension);
    let end = end.trim_end_matches(['.', ' ']);
    let stem = safe(stem);
    let stem = limit(stem.trim().trim_start_matches(['.', ' ']), MAX_NAME.saturating_sub(end.len()));
    let stem = stem.trim_end_matches(['.', ' ']);
    let name = format!("{}{end}", if stem.is_empty() { "Untitled" } else { stem });
    if is_device(&name) { format!("_{name}") } else { name }
}

fn limit(text: &str, bytes: usize) -> &str {
    let mut end = bytes.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn is_device(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or("").to_ascii_lowercase();
    if ["con", "prn", "aux", "nul"].contains(&base.as_str()) {
        return true;
    }
    let digit = base.strip_prefix("com").or_else(|| base.strip_prefix("lpt"));
    digit.is_some_and(|d| d.len() == 1 && ('1'..='9').contains(&d.chars().next().unwrap_or('0')))
}

/// For a series whose folder name belongs to another one.
pub fn taken(folder: &str, series_id: &str) -> String {
    format!("{folder} ({})", &sha(series_id)[..6])
}

/// For a video whose name is used by a different release.
pub fn other_release(file: &str, source: &str) -> String {
    let (stem, extension) = split(file);
    format!("{stem} [{}]{extension}", &sha(source)[..6])
}

pub fn partial(source: &str) -> String {
    format!(".{}.part", &sha(source)[..16])
}

pub fn series_id(library: &str, anime_id: i64) -> String {
    format!("{library}:{anime_id}")
}

/// Pass no number when several files in the series share it.
pub fn episode_id(series_id: &str, number: Option<f64>, name: &str) -> String {
    match number {
        Some(number) => format!("{series_id}#{number}"),
        None => format!("{series_id}#~{}", name.rfind('.').map_or(name, |at| &name[..at])),
    }
}

/// Names this library in series ids. A random UUID kept beside the database.
pub fn library_id(data_dir: &Path) -> Result<String, String> {
    let path = data_dir.join("library-id");
    match OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(mut file) => writeln!(file, "{}", uuid::Uuid::new_v4()).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("Cannot create library-id: {e}")),
    }
    let id = fs::read_to_string(&path).map_err(|e| e.to_string())?.trim().to_string();
    let valid = id.len() == 36 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'));
    if valid { Ok(id) } else { Err("Invalid library-id".into()) }
}

/// JavaScript's `mtimeMs`. Both print the shortest digits that round-trip.
fn mtime_ms(meta: &Metadata) -> f64 {
    let time = meta.modified().ok();
    match time.map(|t| t.duration_since(UNIX_EPOCH)) {
        Some(Ok(d)) => d.as_secs() as f64 * 1000.0 + f64::from(d.subsec_nanos()) / 1_000_000.0,
        Some(Err(e)) => -(e.duration().as_secs_f64() * 1000.0),
        None => 0.0,
    }
}

fn json_string(text: &str) -> String {
    Value::from(text).to_string()
}

/// The PC's file version id. It changes when the file is touched.
pub fn source_id(row: i64, path: &str, meta: &Metadata) -> String {
    let (dev, ino) = device_and_inode(path, meta);
    let version = format!("[{},{},{},{},{}]", json_string(path), dev as f64, ino as f64, meta.len(), mtime_ms(meta));
    format!("{row}-{}", sha(&version))
}

/// Identifies a cover image the way the PC catalog does.
pub fn poster_id(path: &str, meta: &Metadata) -> String {
    sha(&format!("[{},{},{}]", json_string(path), meta.len(), mtime_ms(meta)))
}

#[cfg(unix)]
fn device_and_inode(_path: &str, meta: &Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (meta.dev(), meta.ino())
}

#[cfg(windows)]
fn device_and_inode(path: &str, _meta: &Metadata) -> (u64, u64) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
    let Ok(file) = fs::File::open(path) else { return (0, 0) };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.is_err() {
        return (0, 0);
    }
    (info.dwVolumeSerialNumber.into(), (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow))
}

pub struct SeriesInfo<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub offset: i64,
    pub category: Option<&'a str>,
    pub anilist: Option<i64>,
}

pub struct EpisodeInfo<'a> {
    pub id: &'a str,
    pub number: Option<f64>,
    pub size: u64,
    pub source: &'a str,
    pub duration: f64,
    /// `{kind, start, end}` objects. Empty keeps what the manifest already has.
    pub segments: &'a [Value],
}

/// A manifest this version can trust, with its series id.
pub fn parse(text: &str) -> Option<(String, Value)> {
    let json: Value = serde_json::from_str(text).ok()?;
    if json.get("version")?.as_f64()? != VERSION as f64 {
        return None;
    }
    let id = json.get("seriesId")?.as_str()?.to_string();
    let title = json.get("title")?.as_str()?.trim();
    let valid = (1..=200).contains(&id.encode_utf16().count()) && (1..=500).contains(&title.encode_utf16().count());
    valid.then_some((id, json))
}

/// Whole numbers without a decimal point, as the other writers do.
fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9e15 { json!(value as i64) } else { json!(value) }
}

/// Updates the series fields and keeps the ones we don't know.
pub fn merge_series(manifest: Option<&Value>, series: &SeriesInfo) -> Map<String, Value> {
    let mut out = manifest.and_then(Value::as_object).cloned().unwrap_or_default();
    out.insert("version".into(), json!(VERSION));
    out.insert("seriesId".into(), json!(series.id));
    out.insert("title".into(), json!(series.title));
    out.insert("episodeOffset".into(), json!(series.offset));
    if let Some(category) = series.category {
        out.insert("category".into(), json!(category));
    }
    if let Some(anilist) = series.anilist {
        out.insert("anilistId".into(), json!(anilist));
    }
    if !out.get("episodes").is_some_and(Value::is_array) {
        out.insert("episodes".into(), json!([]));
    }
    out
}

/// Adds or updates the entry with this `file`, keeping other entries and unknown fields.
pub fn merge_episode(manifest: &mut Map<String, Value>, episode: &EpisodeInfo, file: &str, sha: Option<&str>) {
    let Some(list) = manifest.get_mut("episodes").and_then(Value::as_array_mut) else { return };
    let at = list.iter().position(|e| e.get("file").and_then(Value::as_str) == Some(file));
    let at = at.unwrap_or_else(|| {
        list.push(json!({}));
        list.len() - 1
    });
    let Some(entry) = list[at].as_object_mut() else { return };
    entry.insert("episodeId".into(), json!(episode.id));
    entry.insert("file".into(), json!(file));
    match episode.number {
        Some(value) => entry.insert("number".into(), number(value)),
        None => entry.remove("number"),
    };
    entry.insert("size".into(), json!(episode.size));
    entry.insert("source".into(), json!(episode.source));
    if let Some(sha) = sha {
        entry.insert("sha256".into(), json!(sha));
    }
    if episode.duration > 0.0 {
        entry.insert("duration".into(), number(episode.duration));
    }
    if !episode.segments.is_empty() {
        entry.insert("segments".into(), json!(episode.segments));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passes_the_shared_format_cases() {
        let cases: Value = serde_json::from_str(include_str!("../../docs/portable-format/cases.json")).unwrap();
        let text = |v: &Value| v.as_str().unwrap().to_string();
        let mut checked = 0;
        for (key, apply) in [("folder", folder as fn(&str) -> String), ("file", file)] {
            for case in cases[key].as_array().unwrap() {
                assert_eq!(apply(&text(&case[0])), text(&case[1]), "{key} {case}");
                checked += 1;
            }
        }
        let suffix = &cases["suffix"];
        let id = text(&suffix["seriesId"]);
        assert_eq!(taken(&text(&suffix["folder"][0]), &id), text(&suffix["folder"][1]));
        assert_eq!(other_release(&text(&suffix["file"][0]), &text(&suffix["source"])), text(&suffix["file"][1]));
        for case in cases["episodeId"].as_array().unwrap() {
            assert_eq!(episode_id(&id, case[0].as_f64(), &text(&case[1])), text(&case[2]));
            checked += 1;
        }
        assert_eq!(checked, 19);
    }

    #[test]
    fn names_compare_like_a_case_insensitive_drive() {
        assert!(same("FRIEREN", "frieren"));
        assert!(same("e\u{301}clair", "\u{c9}clair"));
        assert!(!same("Frieren", "Frieren 2"));
        assert_eq!(file("com1.mkv"), "_com1.mkv");
        assert_eq!(file("com10.mkv"), "com10.mkv");
    }

    #[test]
    fn rejects_manifests_it_cannot_trust() {
        assert!(parse(include_str!("../../docs/portable-format/example.series.json")).is_some());
        assert!(parse(r#"{"version":2,"seriesId":"a","title":"b"}"#).is_none());
        assert!(parse(r#"{"version":1,"seriesId":"","title":"b"}"#).is_none());
        assert!(parse("{").is_none());
    }
}
