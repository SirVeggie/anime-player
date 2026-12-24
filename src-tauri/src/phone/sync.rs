//! Exchanges progress and categories with paired devices. The newest change wins, with the
//! same clocks as the sync over a drive. Contract: docs/phone-link.md.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::catalog::{self, Result, Row};
use super::files::{hex, sha256};
use crate::export::progress::{self, Category, Play};
use crate::portable;

/// Enough for a few hundred changes. Devices send more in several requests.
pub const MAX_BODY: usize = 256 * 1024;

#[derive(Default, Serialize, Deserialize)]
pub struct Changes {
    #[serde(default)]
    episodes: BTreeMap<String, Play>,
    #[serde(default)]
    categories: BTreeMap<String, Category>,
}

#[derive(Serialize)]
struct State<'a> {
    library: &'a str,
    #[serde(flatten)]
    changes: Changes,
}

/// Every episode by the id that names it on all devices, as in `browse` but without touching the files.
fn episodes(library: &str, rows: Vec<Row>) -> HashMap<String, i64> {
    let key = |row: &Row| (row.anime, row.number.map(f64::to_bits));
    let mut counts: HashMap<_, usize> = HashMap::new();
    for row in &rows {
        *counts.entry(key(row)).or_default() += 1;
    }
    rows.iter()
        .filter_map(|row| {
            let number = row.number.filter(|_| counts[&key(row)] == 1);
            let name = Path::new(&row.path).file_name()?.to_string_lossy();
            Some((portable::episode_id(&portable::series_id(library, row.anime), number, &name), row.id))
        })
        .collect()
}

fn library(database: &Path) -> Result<String> {
    Ok(portable::library_id(database.parent().ok_or("the database has no folder")?)?)
}

/// Everything that ever changed, and the start of its SHA-256, by which a device can say it has it already.
pub fn state(database: &Path) -> Result<(Vec<u8>, String)> {
    let library = library(database)?;
    let conn = catalog::read(database)?;
    let ids: HashMap<i64, String> =
        episodes(&library, catalog::rows(&conn)?).into_iter().map(|(id, row)| (row, id)).collect();
    let mut changes = Changes::default();
    for (row, play) in progress::plays(&conn)? {
        if let Some(id) = ids.get(&row) {
            changes.episodes.insert(id.clone(), play);
        }
    }
    for (anime, category) in progress::categories(&conn)? {
        changes.categories.insert(portable::series_id(&library, anime), category);
    }
    let body = serde_json::to_vec(&State { library: &library, changes })?;
    let revision = hex(&sha256(&body))[..16].to_string();
    Ok((body, revision))
}

/// Takes what is newer, and answers with what this PC has now for everything it was asked about.
/// `None` for a request that makes no sense. The flag tells whether anything changed here.
pub fn apply(database: &Path, body: &[u8]) -> Result<Option<(Changes, bool)>> {
    let Ok(sent) = serde_json::from_slice::<Changes>(body) else { return Ok(None) };
    if !sent.episodes.values().all(Play::is_valid) || !sent.categories.values().all(Category::is_valid) {
        return Ok(None);
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
    let library = library(database)?;
    let mut conn = catalog::write(database)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let known = episodes(&library, catalog::rows(&tx)?);
    let mut answer = Changes::default();
    let mut changed = false;
    for (id, mut play) in sent.episodes {
        let Some(&row) = known.get(&id) else { continue };
        // A device whose clock runs ahead must not win over every later change.
        play.updated = play.updated.min(now);
        changed |= progress::take_play(&tx, row, &play)?;
        answer.episodes.insert(id, progress::play(&tx, row)?);
    }
    for (id, mut category) in sent.categories {
        let Some(anime) = series(&tx, &library, &id)? else { continue };
        category.updated = category.updated.min(now);
        changed |= progress::take_category(&tx, anime, &category)?;
        answer.categories.insert(id, progress::category(&tx, anime)?);
    }
    tx.commit()?;
    Ok(Some((answer, changed)))
}

fn series(conn: &Connection, library: &str, id: &str) -> Result<Option<i64>> {
    let Some(anime) = id.strip_prefix(library).and_then(|rest| rest.strip_prefix(':')?.parse::<i64>().ok()) else {
        return Ok(None);
    };
    let found = conn.query_row("SELECT count(*) FROM anime WHERE id=? AND pending_delete=0", [anime], |r| r.get::<_, i64>(0))?;
    Ok((found == 1).then_some(anime))
}
