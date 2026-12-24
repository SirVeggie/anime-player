//! What a phone sees of the library: the list, posters, video chunks and removal.
//! Payloads, ids and status codes follow android/pc-library.mjs. Reads use their own
//! connection, so a phone never holds the one the window uses.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Serialize, Serializer};

use super::files::{hex, inside, is_video, open, open_inside, sha256};
use crate::portable;

pub const CHUNK: u64 = 8 * 1024 * 1024;
const MAX_IMAGE: u64 = 4 * 1024 * 1024;
/// The size the desktop grid asks for, see src/animePoster.ts.
const POSTER_SIZE: u32 = 184;
const STAT_THREADS: usize = 8;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

const QUERY: &str = "SELECT a.id, e.id, e.path, r.path, a.title, e.episode_number, e.watched,
  e.position_seconds, e.duration_seconds, strftime('%s', e.last_watched_at)
  FROM episodes e JOIN anime a ON a.id=e.anime_id JOIN root_folders r ON r.id=e.root_folder_id
  WHERE e.missing=0 AND e.pending_delete=0 AND a.pending_delete=0";

pub struct Row {
    pub anime: i64,
    pub id: i64,
    pub path: String,
    root: String,
    pub series: String,
    pub number: Option<f64>,
    watched: bool,
    position: f64,
    duration: f64,
    played: Option<String>,
}

fn row(row: &rusqlite::Row) -> rusqlite::Result<Row> {
    Ok(Row {
        anime: row.get(0)?,
        id: row.get(1)?,
        path: row.get(2)?,
        root: row.get(3)?,
        series: row.get(4)?,
        number: row.get(5)?,
        watched: row.get::<_, Option<i64>>(6)?.unwrap_or(0) != 0,
        position: row.get::<_, Option<f64>>(7)?.unwrap_or(0.0),
        duration: row.get::<_, Option<f64>>(8)?.unwrap_or(0.0),
        played: row.get(9)?,
    })
}

pub fn read(database: &Path) -> Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(database, flags)?;
    conn.busy_timeout(Duration::from_millis(1500))?;
    Ok(conn)
}

/// For short writes only: the window's own writes wait for them.
pub fn write(database: &Path) -> Result<Connection> {
    let conn = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute_batch("PRAGMA foreign_keys = ON")?;
    Ok(conn)
}

fn all(database: &Path) -> Result<Vec<Row>> {
    rows(&read(database)?)
}

pub fn rows(conn: &Connection) -> Result<Vec<Row>> {
    let sql = format!("{QUERY} ORDER BY a.title COLLATE NOCASE,e.episode_number,e.file_name");
    let rows = conn.prepare(&sql)?.query_map([], row)?.collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

/// The row a version id belongs to. The caller compares the version.
fn by_id(conn: &Connection, id: &str) -> Result<Option<Row>> {
    let Some(number) = id.split('-').next().and_then(|n| n.parse::<i64>().ok()) else {
        return Ok(None);
    };
    Ok(conn.query_row(&format!("{QUERY} AND e.id=?1"), [number], row).optional()?)
}

/// `<row>-<64 hex>`, as in the Node service's routes.
pub fn is_id(id: &str) -> bool {
    id.split_once('-').is_some_and(|(row, version)| {
        (1..=15).contains(&row.len())
            && !row.starts_with('0')
            && row.bytes().all(|b| b.is_ascii_digit())
            && super::files::is_hex(version, 64)
    })
}

fn version(row: &Row, meta: &Metadata) -> Option<String> {
    let usable = meta.is_file()
        && meta.len() > 0
        && is_video(&row.path)
        && inside(Path::new(&row.root), Path::new(&row.path));
    usable.then(|| portable::source_id(row.id, &row.path, meta))
}

/// Whole numbers without a decimal point, as JavaScript writes them.
#[derive(Clone, Copy)]
struct Number(f64);

impl Serialize for Number {
    fn serialize<S: Serializer>(&self, out: S) -> std::result::Result<S::Ok, S::Error> {
        if self.0.fract() == 0.0 && self.0.abs() < 9_007_199_254_740_992.0 {
            out.serialize_i64(self.0 as i64)
        } else {
            out.serialize_f64(self.0)
        }
    }
}

#[derive(Serialize)]
struct Segment {
    kind: String,
    start: Number,
    end: Number,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    series: String,
    name: String,
    number: Option<Number>,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    watched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    position: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    played: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    series_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    episode_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    segments: Option<Vec<Segment>>,
}

fn entry(row: &Row, meta: &Metadata) -> Option<Entry> {
    let started = !row.watched && row.position >= 60.0;
    Some(Entry {
        id: version(row, meta)?,
        series: row.series.clone(),
        name: Path::new(&row.path).file_name()?.to_string_lossy().into_owned(),
        number: row.number.map(Number),
        size: meta.len(),
        duration: (row.duration > 0.0).then_some(Number(row.duration)),
        watched: row.watched.then_some(true),
        position: started.then_some(Number(row.position)),
        played: (row.watched || started)
            .then(|| row.played.as_ref()?.parse::<i64>().ok().map(|at| at * 1000))
            .flatten(),
        series_id: None,
        episode_id: None,
        segments: None,
    })
}

/// Rows whose file is available now, with their entries.
fn available(database: &Path) -> Result<Vec<(Row, Entry)>> {
    let rows = all(database)?;
    let roots: HashMap<&str, Option<PathBuf>> = rows
        .iter()
        .map(|row| row.root.as_str())
        .collect::<HashSet<_>>()
        .into_iter()
        .map(|root| (root, fs::canonicalize(root).ok()))
        .collect();
    let find = |row: &Row| {
        let root = roots.get(row.root.as_str())?.as_ref()?;
        // Missing or unmounted since the last scan.
        let path = fs::canonicalize(&row.path).ok()?;
        if !inside(root, &path) || !is_video(&path.to_string_lossy()) {
            return None;
        }
        entry(row, &fs::metadata(&path).ok()?)
    };
    // A sleeping disk answers slowly, so ask about several files at once.
    let size = rows.len().div_ceil(STAT_THREADS).max(1);
    let entries: Vec<Option<Entry>> = std::thread::scope(|scope| {
        let parts: Vec<_> = rows
            .chunks(size)
            .map(|part| scope.spawn(|| part.iter().map(find).collect::<Vec<_>>()))
            .collect();
        parts.into_iter().flat_map(|part| part.join().unwrap_or_default()).collect()
    });
    if entries.len() != rows.len() {
        return Err("reading the library folders failed".into());
    }
    Ok(rows.into_iter().zip(entries).filter_map(|(row, entry)| Some((row, entry?))).collect())
}

pub fn library(database: &Path) -> Result<Vec<u8>> {
    let entries: Vec<Entry> = available(database)?.into_iter().map(|(_, entry)| entry).collect();
    Ok(serde_json::to_vec(&entries)?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Series {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    anilist: Option<i64>,
    series: String,
    /// The AniList title, when the desktop is set to show those. `series` stays the identity.
    #[serde(skip_serializing_if = "Option::is_none")]
    display_title: Option<String>,
    /// When the newest episode came in, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    added: Option<i64>,
    category: String,
    offset: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    poster: Option<String>,
}

#[derive(Serialize)]
struct Payload {
    categories: Vec<String>,
    series: Vec<Series>,
    files: Vec<Entry>,
}

pub type Images = HashMap<String, PathBuf>;

/// The `/pc/browse` payload, and the files behind its poster ids.
pub fn browse(database: &Path) -> Result<(Vec<u8>, Images)> {
    let files = available(database)?;
    let folder = database.parent().ok_or("the database has no folder")?;
    let library = portable::library_id(folder)?;
    let mut first: HashMap<i64, &str> = HashMap::new();
    for (row, _) in &files {
        first.entry(row.anime).or_insert(&row.path);
    }

    let conn = read(database)?;
    let categories = conn
        .prepare("SELECT name FROM categories ORDER BY sort_order,id")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let prefer_anilist = crate::library::read_prefer_anilist_display_title(&conn)?;
    struct Title {
        anime: i64,
        cover: Option<String>,
        custom: Option<String>,
        details: Series,
    }
    let titles: Vec<Title> = conn
        .prepare(
            "SELECT a.id,a.anilist_id,a.title,a.tracker_offset,c.name,a.anilist_cover_path,
             a.custom_thumbnail_path,a.anilist_title,strftime('%s',a.latest_episode_at) FROM anime a JOIN categories c ON a.category_id=c.id
             WHERE a.pending_delete=0",
        )?
        .query_map([], |r| {
            let anime = r.get(0)?;
            let anilist: Option<i64> = r.get(1)?;
            let title = r.get::<_, Option<String>>(7)?.map(|title| title.trim().to_string());
            Ok(Title {
                anime,
                cover: r.get(5)?,
                custom: r.get(6)?,
                details: Series {
                    id: portable::series_id(&library, anime),
                    anilist,
                    series: r.get(2)?,
                    display_title: title.filter(|t| prefer_anilist && anilist.is_some() && !t.is_empty()),
                    added: r.get::<_, Option<String>>(8)?.and_then(|at| at.parse::<i64>().ok()).map(|at| at * 1000),
                    category: r.get(4)?,
                    offset: r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    poster: None,
                },
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut segments: HashMap<i64, Vec<Segment>> = HashMap::new();
    let mut query = conn.prepare(
        "SELECT episode_id,kind,start_sec,end_sec FROM episode_op_ed_segments
         WHERE status='matched' AND start_sec>=0 AND end_sec>start_sec AND kind IN ('op','ed')",
    )?;
    let mut found = query.query([])?;
    while let Some(row) = found.next()? {
        segments.entry(row.get(0)?).or_default().push(Segment {
            kind: row.get(1)?,
            start: Number(row.get(2)?),
            end: Number(row.get(3)?),
        });
    }
    drop(found);
    drop(query);
    drop(conn);

    let mut images = Images::new();
    let mut series = Vec::new();
    for Title { anime, cover, custom, details } in titles {
        let Some(path) = first.get(&anime) else { continue };
        let poster = poster(folder, custom.as_deref(), cover.as_deref(), path);
        series.push(Series { poster: poster.as_ref().map(|(id, _)| id.clone()), ..details });
        images.extend(poster);
    }

    // Two files may share a number, such as an OVA. Their names then tell the episodes apart.
    let key = |row: &Row| (row.anime, row.number.map(f64::to_bits));
    let mut counts: HashMap<_, usize> = HashMap::new();
    for (row, _) in &files {
        *counts.entry(key(row)).or_default() += 1;
    }
    let files = files
        .into_iter()
        .map(|(row, mut entry)| {
            let series = portable::series_id(&library, row.anime);
            let number = row.number.filter(|_| counts[&key(&row)] == 1);
            entry.episode_id = Some(portable::episode_id(&series, number, &entry.name));
            entry.series_id = Some(series);
            entry.segments = segments.remove(&row.id);
            entry
        })
        .collect();
    Ok((serde_json::to_vec(&Payload { categories, series, files })?, images))
}

/// Only images the desktop keeps in its own folder, behind an id that says nothing about them.
fn poster(folder: &Path, custom: Option<&str>, cover: Option<&str>, video: &str) -> Option<(String, PathBuf)> {
    let thumbnail = |source: &str| {
        let key = crate::media_tools::cache_key(Path::new(source)).ok()?;
        Some(folder.join("thumbnails").join(format!("{key}-{POSTER_SIZE}.jpg")))
    };
    let usable = |path: PathBuf| {
        let meta = fs::metadata(&path).ok()?;
        (meta.is_file() && meta.len() > 0 && meta.len() <= MAX_IMAGE)
            .then(|| (portable::poster_id(&path.to_string_lossy(), &meta), path))
    };
    let custom = custom.filter(|path| !path.is_empty()).and_then(thumbnail);
    let cover = cover.filter(|path| is_cover(path)).map(|path| folder.join(path));
    custom
        .and_then(usable)
        .or_else(|| cover.and_then(usable))
        .or_else(|| thumbnail(video).and_then(usable))
}

fn is_cover(path: &str) -> bool {
    path.strip_prefix("anilist-covers/").and_then(|name| name.split_once('.')).is_some_and(
        |(name, kind)| {
            !name.is_empty()
                && name.bytes().all(|b| b.is_ascii_digit())
                && ["png", "jpg", "jpeg", "webp"].iter().any(|k| kind.eq_ignore_ascii_case(k))
        },
    )
}

pub fn read_poster(path: &Path, id: &str) -> Result<Option<(&'static str, Vec<u8>)>> {
    use std::io::Read;
    let file = open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_IMAGE || portable::poster_id(&path.to_string_lossy(), &meta) != id {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE).read_to_end(&mut bytes)?;
    let kind = if bytes.starts_with(&[0xff, 0xd8]) {
        "image/jpeg"
    } else if bytes.starts_with(b"\x89PNG") {
        "image/png"
    } else if bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        return Ok(None);
    };
    Ok(Some((kind, bytes)))
}

fn json(text: &str) -> String {
    serde_json::Value::from(text).to_string()
}

/// Up to 8 MiB of one exact file version, with its SHA-256. `None` when the file changed.
pub fn chunk(database: &Path, id: &str, offset: u64) -> Result<Option<(Vec<u8>, String)>> {
    let Some(row) = by_id(&read(database)?, id)? else { return Ok(None) };
    if !is_video(&row.path) {
        return Ok(None);
    }
    let Some(file) = open_inside(&row.root, &row.path)? else { return Ok(None) };
    let meta = file.metadata()?;
    if version(&row, &meta).as_deref() != Some(id) || offset >= meta.len() {
        return Ok(None);
    }
    let mut bytes = vec![0; CHUNK.min(meta.len() - offset) as usize];
    match read_at(&file, &mut bytes, offset) {
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        done => done?,
    }
    // The file may have changed while it was read.
    if version(&row, &file.metadata()?).as_deref() != Some(id) {
        return Ok(None);
    }
    let sha = hex(&sha256(&bytes));
    Ok(Some((bytes, sha)))
}

fn read_at(mut file: &File, bytes: &mut [u8], offset: u64) -> io::Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(bytes)
}

/// The title an episode id belongs to, if the file is still that version, and how many
/// episodes the title has.
pub fn title_of(database: &Path, id: &str) -> Result<Option<(i64, String, usize)>> {
    let conn = read(database)?;
    let Some(row) = by_id(&conn, id)? else { return Ok(None) };
    let same = fs::metadata(&row.path).is_ok_and(|meta| version(&row, &meta).as_deref() == Some(id));
    if !same {
        return Ok(None);
    }
    let count: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM ({QUERY} AND a.id=?1)"),
        [row.anime],
        |row| row.get(0),
    )?;
    Ok(Some((row.anime, row.series, count as usize)))
}

/// The exact videos a phone was shown and may confirm. Folders and other files stay.
pub struct Removal {
    pub anime: i64,
    pub title: String,
    pub token: String,
    files: Vec<(Row, String)>,
}

impl Removal {
    pub fn count(&self) -> usize {
        self.files.len()
    }
}

pub fn removal(database: &Path, id: &str) -> Result<Option<Removal>> {
    let conn = read(database)?;
    let Some(anchor) = by_id(&conn, id)? else { return Ok(None) };
    let rows: Vec<Row> = conn
        .prepare(&format!("{QUERY} AND a.id=?1 ORDER BY e.id"))?
        .query_map([anchor.anime], row)?
        .collect::<rusqlite::Result<_>>()?;
    drop(conn);
    let mut files = Vec::new();
    for row in rows {
        let real = fs::canonicalize(&row.path)?;
        if !inside(&fs::canonicalize(&row.root)?, &real) || !is_video(&real.to_string_lossy()) {
            return Ok(None);
        }
        let Some(version) = version(&row, &fs::symlink_metadata(&row.path)?) else {
            return Ok(None);
        };
        files.push((row, version));
    }
    if !files.iter().any(|(_, version)| version == id) {
        return Ok(None);
    }
    let versions: Vec<String> = files.iter().map(|(_, version)| json(version)).collect();
    let text = format!("[{},{},[{}]]", anchor.anime, json(&anchor.series), versions.join(","));
    let token = hex(&sha256(text.as_bytes()));
    Ok(Some(Removal { anime: anchor.anime, title: anchor.series, token, files }))
}

/// Trashes the confirmed videos and returns how many went. Stops at the first that changed
/// or can't be trashed. Each row goes right after its file, so no write waits for the trash.
pub fn remove(
    database: &Path,
    removal: &Removal,
    trash: impl Fn(&Path) -> std::result::Result<(), String>,
) -> Result<usize> {
    let conn = write(database)?;
    let mut moved = 0;
    for (row, expected) in &removal.files {
        let path = Path::new(&row.path);
        let current = fs::symlink_metadata(path).ok().and_then(|meta| version(row, &meta));
        if current.as_ref() != Some(expected) || trash(path).is_err() {
            break;
        }
        // The file is gone either way. A row that stays is marked missing by the next scan.
        let _ = conn.execute("DELETE FROM episodes WHERE id=?1 AND path=?2", params![row.id, row.path]);
        moved += 1;
    }
    conn.execute(
        "DELETE FROM anime WHERE id=?1 AND NOT EXISTS (SELECT 1 FROM episodes WHERE anime_id=?1)",
        [removal.anime],
    )?;
    crate::db::refresh_anime_latest_episode_at(&conn)?;
    Ok(moved)
}

/// Resolve a version exactly as for original chunks. No paths or FFmpeg arguments
/// are accepted from the phone.
pub fn stream_path(database: &Path, id: &str) -> Result<Option<PathBuf>> {
    let Some(row) = by_id(&read(database)?, id)? else { return Ok(None) };
    let Some(file) = open_inside(&row.root, &row.path)? else { return Ok(None) };
    if version(&row, &file.metadata()?).as_deref() != Some(id) {
        return Ok(None);
    }
    Ok(Some(fs::canonicalize(row.path)?))
}
