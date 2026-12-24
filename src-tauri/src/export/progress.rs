//! Single-owner offline sync. Never put playback state in the export manifest.
use super::*;
use rusqlite::{params, Connection};
use std::collections::{BTreeMap, HashSet};
use std::io::Read;

const FILE: &str = ".kinokoi-progress.json";
const STAGE: &str = ".kinokoi-progress.tmp";
const LIMIT: u64 = 16 * 1024 * 1024;
static SYNC: Mutex<()> = Mutex::new(());

// last_watched_at can be cleared deliberately. Remember when that happened too.
pub(crate) fn install(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS progress_clock (
        episode INTEGER PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE, stamp INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS category_clock (
        series INTEGER PRIMARY KEY REFERENCES anime(id) ON DELETE CASCADE, stamp INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS progress_change AFTER UPDATE OF watched,position_seconds ON episodes
        BEGIN INSERT INTO progress_clock VALUES (NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER))
        ON CONFLICT(episode) DO UPDATE SET stamp=max(stamp+1,excluded.stamp); END;
        CREATE TRIGGER IF NOT EXISTS category_change AFTER UPDATE OF category_id ON anime
        WHEN OLD.category_id != NEW.category_id
        BEGIN INSERT INTO category_clock VALUES (NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER))
        ON CONFLICT(series) DO UPDATE SET stamp=max(stamp+1,excluded.stamp); END;")
}

const MAX_TIME: i64 = 253402300799999;

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct Play {
    pub updated: i64,
    position: f64,
    duration: f64,
    watched: bool,
}
impl Play {
    pub fn is_valid(&self) -> bool {
        (1..=MAX_TIME).contains(&self.updated) && self.position >= 0. && self.position <= self.duration
    }
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Category {
    pub updated: i64,
    name: String,
}
impl Category {
    pub fn is_valid(&self) -> bool {
        (0..=MAX_TIME).contains(&self.updated) && !self.name.trim().is_empty() && self.name.len() <= 1000
    }
}

/// When each episode last changed. Rows from before the clocks fall back to their dates, 0 if never played.
const PLAY: &str = "SELECT e.id,coalesce(k.stamp,unixepoch(e.last_watched_at)*1000,
    CASE WHEN watched OR position_seconds>0 THEN unixepoch(updated_at)*1000 END,0) AS changed,
    position_seconds,duration_seconds,watched FROM episodes e LEFT JOIN progress_clock k ON k.episode=e.id";
const CATEGORY: &str = "SELECT a.id,coalesce(k.stamp,0) AS changed,c.name FROM anime a
    JOIN categories c ON c.id=a.category_id LEFT JOIN category_clock k ON k.series=a.id";

fn read_play(r: &rusqlite::Row) -> rusqlite::Result<(i64, Play)> {
    let position: f64 = r.get(2)?;
    let duration = r.get::<_, f64>(3)?.max(position);
    Ok((r.get(0)?, Play { updated: r.get(1)?, position, duration, watched: r.get(4)? }))
}
fn read_category(r: &rusqlite::Row) -> rusqlite::Result<(i64, Category)> {
    Ok((r.get(0)?, Category { updated: r.get(1)?, name: r.get(2)? }))
}

pub(crate) fn play(conn: &Connection, episode: i64) -> rusqlite::Result<Play> {
    conn.query_row(&format!("{PLAY} WHERE e.id=?"), [episode], read_play).map(|(_, play)| play)
}
pub(crate) fn category(conn: &Connection, anime: i64) -> rusqlite::Result<Category> {
    conn.query_row(&format!("{CATEGORY} WHERE a.id=?"), [anime], read_category).map(|(_, category)| category)
}
/// All episodes that were ever played or reset.
pub(crate) fn plays(conn: &Connection) -> rusqlite::Result<Vec<(i64, Play)>> {
    conn.prepare(&format!("{PLAY} WHERE changed>0"))?.query_map([], read_play)?.collect()
}
/// All series whose category was changed since that is recorded.
pub(crate) fn categories(conn: &Connection) -> rusqlite::Result<Vec<(i64, Category)>> {
    conn.prepare(&format!("{CATEGORY} WHERE changed>0 AND a.pending_delete=0"))?.query_map([], read_category)?.collect()
}

/// Applies a change from another device if it is newer.
pub(crate) fn take_play(conn: &Connection, episode: i64, p: &Play) -> rusqlite::Result<bool> {
    if p.updated <= play(conn, episode)?.updated {
        return Ok(false);
    }
    conn.execute("UPDATE episodes SET watched=?1,position_seconds=?2,duration_seconds=CASE WHEN ?3>0 THEN ?3 ELSE duration_seconds END,
        last_watched_at=CASE WHEN ?1 OR ?2>0 THEN datetime(?4/1000,'unixepoch') END, updated_at=CURRENT_TIMESTAMP WHERE id=?5",
        params![p.watched, p.position, p.duration, p.updated, episode])?;
    // The trigger just stamped it with the current time.
    conn.execute("INSERT OR REPLACE INTO progress_clock VALUES (?,?)", params![episode, p.updated])?;
    conn.execute("UPDATE anime SET last_watched_at=(SELECT max(last_watched_at) FROM episodes WHERE anime_id=anime.id
        AND missing=0 AND pending_delete=0) WHERE id=(SELECT anime_id FROM episodes WHERE id=?1)", [episode])?;
    Ok(true)
}
pub(crate) fn take_category(conn: &Connection, anime: i64, c: &Category) -> rusqlite::Result<bool> {
    if c.updated <= category(conn, anime)?.updated {
        return Ok(false);
    }
    conn.execute("INSERT OR IGNORE INTO categories(name,sort_order) SELECT ?1,coalesce(max(sort_order),0)+1 FROM categories", [&c.name])?;
    conn.execute("UPDATE anime SET category_id=(SELECT id FROM categories WHERE name=?1) WHERE id=?2", params![c.name, anime])?;
    conn.execute("INSERT OR REPLACE INTO category_clock VALUES (?,?)", params![anime, c.updated])?;
    Ok(true)
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    version: u32,
    episodes: BTreeMap<String, Play>,
    categories: BTreeMap<String, Category>,
}

fn read(root: &Path) -> Result<Snapshot, String> {
    for name in [FILE, STAGE] {
        let path = root.join(name);
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(m) if m.is_file() && m.len() <= LIMIT => (),
            _ => return Err("Cannot safely read drive progress.".into()),
        }
        let file = fs::File::open(path).map_err(|e| e.to_string())?;
        let data: Snapshot = serde_json::from_reader(file.take(LIMIT))
            .map_err(|e| format!("Invalid drive progress: {e}"))?;
        if data.version != 1
            || !data.episodes.values().all(Play::is_valid)
            || !data.categories.values().all(Category::is_valid)
        {
            return Err("Unsupported or damaged drive progress.".into());
        }
        return Ok(data);
    }
    Ok(Snapshot {
        version: 1,
        episodes: BTreeMap::new(),
        categories: BTreeMap::new(),
    })
}

fn merge(
    conn: &mut Connection,
    data: &mut Snapshot,
    series: &Series,
    id: i64,
    keys: &HashSet<&str>,
) -> rusqlite::Result<usize> {
    let tx = conn.transaction()?;
    let taken = match data.categories.get(&series.id) {
        Some(c) => take_category(&tx, id, c)?,
        None => false,
    };
    if !taken {
        data.categories.insert(series.id.clone(), category(&tx, id)?);
    }
    let mut count = 0;
    for e in &series.episodes {
        if !keys.contains(e.id.as_str()) {
            continue;
        }
        count += 1;
        let taken = match data.episodes.get(&e.id) {
            Some(p) => take_play(&tx, e.row, p)?,
            None => false,
        };
        let local = play(&tx, e.row)?;
        if !taken && local.updated > 0 {
            data.episodes.insert(e.id.clone(), local);
        }
    }
    tx.commit()?;
    Ok(count)
}

pub(super) fn sync(db: &AppDatabase, root: &Path) -> Result<usize, String> {
    let _guard = SYNC.try_lock().map_err(|_| "Sync already running")?;
    if let Some(problem) = destination(root, &library_roots(db)?).0.problem {
        return Err(problem);
    }
    let dir = db.path().parent().ok_or("No data folder")?;
    let library = portable::library_id(dir)?;
    let mut data = read(root)?;
    let mut count = 0;
    for folder in Drive::read(root).map_err(|e| e.to_string())?.folders {
        let drive::Owner::Series(sid, Some(manifest)) = folder.owner else {
            continue;
        };
        let Some(id) = sid
            .strip_prefix(&format!("{library}:"))
            .and_then(|s| s.parse::<i64>().ok())
        else {
            continue;
        };
        let Some(rows) = db.with_conn(|c| catalog::read(c, id))? else {
            continue;
        };
        let series = catalog::build(rows, &library, dir);
        if series.id != sid {
            continue;
        }
        let keys = manifest["episodes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|e| e["episodeId"].as_str())
            .collect::<HashSet<_>>();
        if keys.is_empty() {
            continue;
        }
        count +=
            db.with_conn(|c| merge(c, &mut data, &series, id, &keys).map_err(|e| e.to_string()))?;
    }
    if count == 0 {
        return Err("No exported episodes from this library found here.".into());
    }
    let bytes = serde_json::to_vec(&data).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("Drive progress exceeds 16 MiB.".into());
    }
    drive::replace(root, FILE, STAGE, &bytes).map_err(|e| e.to_string())?;
    volume::flush(root).map_err(|e| e.to_string())?;
    Ok(count)
}

#[tauri::command]
pub async fn sync_progress(app: AppHandle, path: String) -> Result<usize, String> {
    blocking(app, move |app| {
        let result = sync(&app.state::<AppDatabase>(), Path::new(&path));
        crate::library_ops::notify_library_changed(app, "progress-sync");
        result
    })
    .await
}
