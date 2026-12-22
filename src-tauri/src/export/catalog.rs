//! What the PC library knows about a series, with the ids android/pc-library.mjs gives it.

use std::collections::HashMap;
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::portable;

pub struct Series {
    pub id: String,
    pub title: String,
    pub offset: i64,
    pub category: Option<String>,
    pub anilist: Option<i64>,
    /// In playback order.
    pub episodes: Vec<Episode>,
    /// Images to try as the cover, best first.
    pub covers: Vec<PathBuf>,
}

#[derive(Clone)]
pub struct Episode {
    pub row: i64,
    pub path: String,
    pub name: String,
    pub number: Option<f64>,
    pub size: u64,
    pub duration: f64,
    pub watched: bool,
    pub position: f64,
    /// When it was last watched, 0 if never.
    pub updated: i64,
    pub id: String,
    /// Empty when the file can't be reached.
    pub source: String,
    pub segments: Vec<Value>,
}

/// Database rows, read quickly so that slow disks don't hold the database.
pub struct Rows {
    anime_id: i64,
    title: String,
    offset: i64,
    category: Option<String>,
    anilist: Option<i64>,
    cover: Option<String>,
    custom: Option<String>,
    episodes: Vec<(Episode, String)>,
}

pub fn read(conn: &Connection, anime_id: i64) -> Result<Option<Rows>, String> {
    let rows = conn
        .query_row(
            "SELECT a.title,a.tracker_offset,c.name,a.anilist_id,a.anilist_cover_path,a.custom_thumbnail_path
             FROM anime a JOIN categories c ON a.category_id=c.id WHERE a.id=? AND a.pending_delete=0",
            [anime_id],
            |r| {
                Ok(Rows {
                    anime_id,
                    title: r.get(0)?,
                    offset: r.get(1)?,
                    category: r.get(2)?,
                    anilist: r.get(3)?,
                    cover: r.get(4)?,
                    custom: r.get(5)?,
                    episodes: Vec::new(),
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(mut rows) = rows else { return Ok(None) };

    let mut segments: HashMap<i64, Vec<Value>> = HashMap::new();
    let mut query = conn
        .prepare(
            "SELECT s.episode_id,s.kind,s.start_sec,s.end_sec FROM episode_op_ed_segments s
             JOIN episodes e ON e.id=s.episode_id
             WHERE e.anime_id=? AND s.status='matched' AND s.start_sec>=0 AND s.end_sec>s.start_sec
               AND s.kind IN ('op','ed') ORDER BY s.start_sec",
        )
        .map_err(|e| e.to_string())?;
    let found = query
        .query_map([anime_id], |r| Ok((r.get(0)?, r.get::<_, String>(1)?, r.get::<_, f64>(2)?, r.get::<_, f64>(3)?)))
        .map_err(|e| e.to_string())?;
    for segment in found {
        let (id, kind, start, end) = segment.map_err(|e| e.to_string())?;
        segments.entry(id).or_default().push(json!({"kind": kind, "start": start, "end": end}));
    }

    let mut query = conn
        .prepare(
            "SELECT e.id,e.path,r.path,e.episode_number,e.duration_seconds,e.watched,e.position_seconds,
                    CAST(strftime('%s',e.last_watched_at) AS INTEGER),e.size
             FROM episodes e JOIN root_folders r ON r.id=e.root_folder_id
             WHERE e.anime_id=? AND e.missing=0 AND e.pending_delete=0
             ORDER BY e.episode_number IS NULL,e.episode_number,e.relative_path COLLATE NOCASE",
        )
        .map_err(|e| e.to_string())?;
    let found = query
        .query_map([anime_id], |r| {
            let row: i64 = r.get(0)?;
            let path: String = r.get(1)?;
            Ok((
                Episode {
                    row,
                    name: Path::new(&path).file_name().unwrap_or_default().to_string_lossy().into_owned(),
                    path,
                    number: r.get(3)?,
                    duration: r.get(4)?,
                    watched: r.get(5)?,
                    position: r.get(6)?,
                    updated: r.get::<_, Option<i64>>(7)?.unwrap_or(0),
                    size: r.get::<_, i64>(8)?.max(0) as u64,
                    id: String::new(),
                    source: String::new(),
                    segments: segments.remove(&row).unwrap_or_default(),
                },
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    rows.episodes = found.collect::<Result<_, _>>().map_err(|e| e.to_string())?;
    Ok(Some(rows))
}

/// Looks at the files and names everything.
pub fn build(rows: Rows, library: &str, data_dir: &Path) -> Series {
    let id = portable::series_id(library, rows.anime_id);
    let mut roots: HashMap<String, Option<PathBuf>> = HashMap::new();
    let mut episodes = Vec::new();
    for (mut episode, root) in rows.episodes {
        let real = roots.entry(root.clone()).or_insert_with(|| fs::canonicalize(&root).ok());
        if let Some(meta) = real.as_deref().and_then(|real| usable(&episode.path, &root, real)) {
            episode.size = meta.len();
            episode.source = portable::source_id(episode.row, &episode.path, &meta);
        }
        episodes.push(episode);
    }
    // Two files may share a number, such as an OVA. Their names then tell the episodes apart.
    // The phone catalog doesn't list the rarer formats, so those can't change its ids.
    let numbers: Vec<_> = episodes
        .iter()
        .filter(|e| !e.source.is_empty())
        .filter_map(|e| e.number.map(|n| (n, is_phone_video(&e.name))))
        .collect();
    for episode in &mut episodes {
        let phone = is_phone_video(&episode.name);
        let shared = |n: &f64| numbers.iter().filter(|(other, listed)| other == n && (*listed || !phone)).count();
        let number = episode.number.filter(|n| shared(n) == 1);
        episode.id = portable::episode_id(&id, number, &episode.name);
    }

    let thumbnail = |source: &str| {
        let key = crate::media_tools::cache_key(Path::new(source)).ok()?;
        Some(data_dir.join("thumbnails").join(format!("{key}-184.jpg")))
    };
    let anilist = rows.cover.filter(|path| is_cover_path(path)).map(|path| data_dir.join(path));
    let first = episodes.iter().find(|e| !e.source.is_empty()).map(|e| e.path.clone());
    let covers = [
        rows.custom.as_deref().and_then(thumbnail),
        // Windows keeps no thumbnail files, so use the picked image itself.
        rows.custom.as_ref().map(PathBuf::from),
        anilist,
        first.as_deref().and_then(thumbnail),
    ];
    Series {
        id,
        title: rows.title,
        offset: rows.offset,
        category: rows.category,
        anilist: rows.anilist,
        episodes,
        covers: covers.into_iter().flatten().collect(),
    }
}

/// The formats android/pc-library.mjs lists.
fn is_phone_video(name: &str) -> bool {
    const LISTED: [&str; 13] =
        ["mkv", "mp4", "m4v", "avi", "webm", "mov", "wmv", "flv", "ts", "m2ts", "ogm", "mpg", "mpeg"];
    name.rsplit_once('.').is_some_and(|(_, ext)| LISTED.contains(&ext.to_ascii_lowercase().as_str()))
}

fn is_cover_path(path: &str) -> bool {
    let name = path.to_ascii_lowercase();
    let Some((stem, extension)) = name.strip_prefix("anilist-covers/").and_then(|n| n.split_once('.')) else {
        return false;
    };
    !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_digit()) && ["png", "jpg", "jpeg", "webp"].contains(&extension)
}

/// Only plain, non-empty videos that really are inside their library folder.
fn usable(path: &str, root: &str, real_root: &Path) -> Option<Metadata> {
    let file = Path::new(path);
    if !file.starts_with(root) || !crate::scanner::is_video_file(file) {
        return None;
    }
    let real = fs::canonicalize(file).ok()?;
    let meta = fs::metadata(&real).ok()?;
    (real.starts_with(real_root) && crate::scanner::is_video_file(&real) && meta.is_file() && meta.len() > 0)
        .then_some(meta)
}

/// The first usable cover with the id the PC catalog gives it.
pub fn cover(series: &Series) -> Option<(Vec<u8>, String)> {
    series.covers.iter().find_map(|path| {
        let meta = fs::metadata(path).ok()?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > portable::MAX_COVER {
            return None;
        }
        let bytes = fs::read(path).ok()?;
        let image = bytes.starts_with(&[0xff, 0xd8])
            || bytes.starts_with(&[0x89, b'P', b'N', b'G'])
            || bytes.get(8..12) == Some(b"WEBP");
        image.then(|| (bytes, portable::poster_id(&path.to_string_lossy(), &meta)))
    })
}

/// The current episode in playback order. Same rules as android/ui/select.ts.
pub fn current(list: &[Episode]) -> usize {
    let mut recent: Option<usize> = None;
    for (i, e) in list.iter().enumerate() {
        if e.updated > 0 && recent.is_none_or(|r| e.updated > list[r].updated) {
            recent = Some(i);
        }
    }
    if let Some(recent) = recent {
        if !list[recent].watched {
            return recent;
        }
        let next = list.iter().skip(recent + 1).position(|e| !e.watched).map(|i| i + recent + 1);
        return next.unwrap_or(if recent + 1 < list.len() { recent + 1 } else { 0 });
    }
    if let Some(started) = list.iter().position(|e| !e.watched && e.position > 0.0) {
        return started;
    }
    let next = list.iter().rposition(|e| e.watched).map_or(0, |i| i + 1);
    // A finished series starts over.
    if next < list.len() { next } else { 0 }
}

/// From the current episode on. Skipping watched ones never drops the current one.
pub fn remaining(list: &[Episode], skip_watched: bool) -> Vec<usize> {
    let from = current(list);
    (from..list.len()).filter(|&i| i == from || !(skip_watched && list[i].watched)).collect()
}
