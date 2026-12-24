//! Export: copies series to a USB drive or SD card in the portable library format.

mod catalog;
mod copy;
mod drive;
pub(crate) mod progress;
#[cfg(test)]
mod tests;
mod volume;

use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::db::AppDatabase;
use crate::portable;
use catalog::{Episode, Series};
use copy::{drive_error, Fail};
use drive::{Drive, Entry, Place};

const UPDATED_EVENT: &str = "export://updated";
const DESTINATION_KEY: &str = "export_destination";
const SKIP_WATCHED_KEY: &str = "export_skip_watched";
/// Always left free on the drive.
const RESERVE: u64 = 1 << 30;
const FAT32_MAX: u64 = u32::MAX as u64;

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    All,
    Remaining,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pick {
    anime_id: i64,
    mode: Mode,
}

#[derive(Debug, Clone)]
enum Select {
    All,
    Remaining { skip_watched: bool },
    /// The episodes of an earlier run, for Retry.
    Rows(Vec<i64>),
}

type Wanted = Vec<(i64, Select)>;

fn wanted(picks: &[Pick], skip_watched: bool) -> Wanted {
    let select = |mode| match mode {
        Mode::All => Select::All,
        Mode::Remaining => Select::Remaining { skip_watched },
    };
    picks.iter().map(|pick| (pick.anime_id, select(pick.mode))).collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    path: String,
    free: u64,
    total: u64,
    /// Why nothing can be copied here.
    problem: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesPlan {
    anime_id: i64,
    copy: usize,
    present: usize,
    /// Still to be written.
    bytes: u64,
    /// The first selected episode, for Remaining.
    from: Option<String>,
    problems: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    destination: Destination,
    series: Vec<SeriesPlan>,
    copy: usize,
    present: usize,
    bytes: u64,
    /// What the drive can take, after the reserve.
    available: u64,
    fits: bool,
}

struct Task {
    episode: Episode,
    name: String,
}

struct Job {
    series: Series,
    folder: usize,
    copy: Vec<Task>,
    /// Every video of the series that the drive has, for refreshing its details.
    present: Vec<Task>,
    failures: Vec<Failure>,
}

struct Prepared {
    root: PathBuf,
    drive: Drive,
    volume: volume::Volume,
    jobs: Vec<Job>,
    plan: Plan,
    /// The same episodes again, whatever is watched meanwhile.
    retry: Wanted,
}

/// Reads one series from the library, or None when it is gone.
type Load<'a> = &'a dyn Fn(i64) -> Result<Option<Series>, String>;

fn destination(path: &Path, roots: &[PathBuf]) -> (Destination, Option<volume::Volume>) {
    let volume = volume::volume(path).ok().filter(|_| path.is_dir());
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let library = roots.iter().find(|root| {
        let root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        real.starts_with(&root) || root.starts_with(&real)
    });
    let problem = if volume.is_none() {
        Some("This folder isn't available. Connect the drive or choose another folder.".to_string())
    } else if let Some(root) = library {
        Some(format!("This folder overlaps your library folder {}. Choose a separate folder.", root.display()))
    } else if !volume::writable(path) {
        Some("This folder is read-only. Choose another folder or check the drive.".to_string())
    } else {
        None
    };
    let info = Destination {
        path: path.to_string_lossy().into_owned(),
        free: volume.map_or(0, |v| v.free),
        total: volume.map_or(0, |v| v.total),
        problem,
    };
    (info, volume)
}

fn prepare(root: &Path, roots: &[PathBuf], wanted: &Wanted, load: Load) -> Result<Prepared, String> {
    let (destination, volume) = destination(root, roots);
    prepare_on(root, destination, volume, wanted, load)
}

fn prepare_on(
    root: &Path,
    destination: Destination,
    volume: Option<volume::Volume>,
    wanted: &Wanted,
    load: Load,
) -> Result<Prepared, String> {
    if let Some(problem) = &destination.problem {
        return Err(problem.clone());
    }
    let volume = volume.ok_or(copy::GONE)?;
    let read_error = |e: std::io::Error| format!("Cannot read the drive: {e}");
    let mut drive = Drive::read(root).map_err(read_error)?;
    let mut jobs = Vec::new();
    let mut plans = Vec::new();
    let mut retry = Vec::new();
    for (anime_id, select) in wanted {
        let mut plan = SeriesPlan { anime_id: *anime_id, ..Default::default() };
        let Some(series) = load(*anime_id)? else {
            plan.problems.push("This series is no longer in the library.".into());
            plans.push(plan);
            continue;
        };
        let picked = match select {
            Select::All => (0..series.episodes.len()).collect(),
            Select::Remaining { skip_watched } => catalog::remaining(&series.episodes, *skip_watched),
            Select::Rows(rows) => {
                (0..series.episodes.len()).filter(|&i| rows.contains(&series.episodes[i].row)).collect::<Vec<_>>()
            }
        };
        retry.push((*anime_id, Select::Rows(picked.iter().map(|&i| series.episodes[i].row).collect())));
        if matches!(select, Select::Remaining { .. }) {
            plan.from = picked.first().map(|&i| label(&series, &series.episodes[i]));
        }
        let folder = match drive.folder(&series.id, &series.title) {
            Ok(folder) => folder,
            Err(problem) => {
                plan.problems.push(problem);
                plans.push(plan);
                continue;
            }
        };
        let mut files =
            if drive.folders[folder].exists { drive::list(&drive.path(folder)).map_err(read_error)? } else { Vec::new() };
        let mut job = Job { folder, copy: Vec::new(), present: Vec::new(), failures: Vec::new(), series };
        let mut missing = 0;
        for (i, episode) in job.series.episodes.iter().enumerate() {
            let chosen = picked.contains(&i);
            if episode.source.is_empty() {
                missing += usize::from(chosen);
                continue;
            }
            let task = |name| Task { episode: episode.clone(), name };
            let mut fail = |error: &str| {
                plan.problems.push(format!("{}: {error}", episode.name));
                job.failures.push(Failure { series: job.series.title.clone(), file: episode.name.clone(), error: error.into() });
            };
            match drive::place(&files, episode) {
                Ok(Place::Present(name)) => {
                    plan.present += usize::from(chosen);
                    job.present.push(task(name));
                }
                Ok(Place::Copy { .. }) if !chosen => {}
                Ok(Place::Copy { .. }) if volume.fat32 && episode.size > FAT32_MAX => fail(copy::TOO_LARGE),
                Ok(Place::Copy { name, partial }) => {
                    plan.copy += 1;
                    plan.bytes += episode.size - partial;
                    // Later files in this run must not pick the same name.
                    files.push(Entry { name: name.clone(), size: Some(episode.size) });
                    job.copy.push(task(name));
                }
                Err(_) if !chosen => {}
                Err(problem) => fail(&problem),
            }
        }
        if missing > 0 {
            let files = if missing == 1 { "1 file isn't".into() } else { format!("{missing} files aren't") };
            let error = format!("{files} available on this PC right now.");
            job.failures.push(Failure { series: job.series.title.clone(), file: String::new(), error: error.clone() });
            plan.problems.push(error);
        }
        plans.push(plan);
        jobs.push(job);
    }
    let bytes = plans.iter().map(|p| p.bytes).sum();
    let available = volume.free.saturating_sub(RESERVE);
    let plan = Plan {
        destination,
        copy: plans.iter().map(|p| p.copy).sum(),
        present: plans.iter().map(|p| p.present).sum(),
        bytes,
        available,
        fits: bytes <= available,
        series: plans,
    };
    Ok(Prepared { root: root.to_path_buf(), drive, volume, jobs, plan, retry })
}

fn label(series: &Series, episode: &Episode) -> String {
    match episode.number {
        Some(number) => format!("episode {}", number - series.offset as f64),
        None => episode.name.clone(),
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    #[default]
    Idle,
    Running,
    Done,
    Canceled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Failure {
    series: String,
    /// Empty for problems of the whole series.
    file: String,
    error: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Counts runs, so that the UI can tell a new result from an old one.
    run: u64,
    state: State,
    canceling: bool,
    destination: String,
    series: String,
    file: String,
    copied: usize,
    /// Episodes to copy in this run.
    total: usize,
    present: usize,
    bytes: u64,
    total_bytes: u64,
    /// Bytes per second, 0 until known.
    speed: f64,
    failures: Vec<Failure>,
    error: Option<String>,
    /// Everything is written out, so the drive can be ejected.
    safe: bool,
}

/// Tracks progress and tells the UI a few times per second.
struct Tracker<'a> {
    status: Status,
    /// Bytes of finished files.
    base: u64,
    last: Instant,
    recent: VecDeque<(Instant, u64)>,
    written: u64,
    publish: &'a mut dyn FnMut(&Status),
}

impl Tracker<'_> {
    fn show(&mut self) {
        self.last = Instant::now();
        (self.publish)(&self.status);
    }

    fn progress(&mut self, file_bytes: u64, written: bool) {
        let bytes = self.base + file_bytes;
        let now = Instant::now();
        if written {
            self.written += bytes.saturating_sub(self.status.bytes);
            self.recent.push_back((now, self.written));
            while self.recent.len() > 2 && now - self.recent[0].0 > Duration::from_secs(10) {
                self.recent.pop_front();
            }
            let (since, from) = self.recent[0];
            let seconds = (now - since).as_secs_f64();
            if seconds > 1.0 {
                self.status.speed = (self.written - from) as f64 / seconds;
            }
        }
        self.status.bytes = bytes;
        if now - self.last > Duration::from_millis(250) {
            self.show();
        }
    }
}

struct Options<'a> {
    cancel: &'a AtomicBool,
    /// Draws a cover when the library has none yet.
    draw_cover: &'a dyn Fn(&Series),
    /// Tests fail writes here after a number of bytes.
    fault: Option<(u64, i32)>,
}

fn run(mut prepared: Prepared, options: &Options, tracker: &mut Tracker) {
    let result = copy_all(&mut prepared, options, tracker);
    let flushed = connected(&prepared).and_then(|()| volume::flush(&prepared.root).map_err(|e| drive_error(&e)));
    let status = &mut tracker.status;
    status.safe = flushed.is_ok();
    status.canceling = false;
    status.state = State::Done;
    match result.and(flushed) {
        Ok(()) => {}
        Err(Fail::Canceled) => status.state = State::Canceled,
        Err(Fail::Drive(error) | Fail::Episode(error)) => {
            status.state = State::Failed;
            status.error = Some(error);
        }
    }
    tracker.show();
}

/// An unmounted drive can leave an ordinary folder behind, which must not fill up instead.
fn connected(prepared: &Prepared) -> Result<(), Fail> {
    let there = volume::volume(&prepared.root).is_ok_and(|v| v.id == prepared.volume.id);
    if there && fs::read_dir(&prepared.root).is_ok() { Ok(()) } else { Err(Fail::Drive(copy::GONE.into())) }
}

fn copy_all(prepared: &mut Prepared, options: &Options, tracker: &mut Tracker) -> Result<(), Fail> {
    for mut job in std::mem::take(&mut prepared.jobs) {
        tracker.status.failures.append(&mut job.failures);
        if job.copy.is_empty() && job.present.is_empty() {
            continue;
        }
        tracker.status.series = job.series.title.clone();
        let folder = prepared.drive.path(job.folder);
        let mut details = Details::new(prepared.drive.manifest(job.folder), &job.series, options.draw_cover);
        if !job.present.is_empty() {
            for task in &job.present {
                details.add(&task.episode, &task.name, None);
            }
            if let Err(e) = details.save(&folder) {
                fail(prepared, tracker, &job.series, "", details_error(&e))?;
            }
        }
        for task in job.copy {
            if options.cancel.load(Ordering::Relaxed) {
                return Err(Fail::Canceled);
            }
            tracker.status.file = task.episode.name.clone();
            tracker.show();
            let size = task.episode.size;
            let copied = connected(prepared).and_then(|()| {
                fs::create_dir_all(&folder).map_err(|e| drive_error(&e))?;
                let partial = fs::symlink_metadata(folder.join(portable::partial(&task.episode.source)));
                let missing = size.saturating_sub(partial.map_or(0, |meta| meta.len()));
                let free = volume::volume(&folder).map_err(|e| drive_error(&e))?.free;
                if missing > free.saturating_sub(RESERVE) {
                    return Err(Fail::Drive(copy::FULL.into()));
                }
                copy::copy(&task.episode, &folder, &task.name, options.cancel, &mut |bytes, written| {
                    tracker.progress(bytes, written);
                    match options.fault {
                        Some((after, code)) if written && tracker.written >= after => {
                            Err(std::io::Error::from_raw_os_error(code))
                        }
                        _ => Ok(()),
                    }
                })
            });
            match copied {
                Ok(sha) => {
                    tracker.base += size;
                    tracker.status.bytes = tracker.base;
                    tracker.status.copied += 1;
                    details.add(&task.episode, &task.name, Some(&sha));
                    if let Err(e) = details.save(&folder) {
                        fail(prepared, tracker, &job.series, &task.episode.name, details_error(&e))?;
                    }
                }
                Err(Fail::Canceled) => return Err(Fail::Canceled),
                Err(error) => {
                    fail(prepared, tracker, &job.series, &task.episode.name, error)?;
                    tracker.status.total_bytes = tracker.status.total_bytes.saturating_sub(size);
                    tracker.status.bytes = tracker.base;
                }
            }
        }
    }
    Ok(())
}

fn details_error(e: &std::io::Error) -> Fail {
    match drive_error(e) {
        Fail::Episode(_) => Fail::Episode(format!("The series details couldn't be saved: {e}")),
        other => other,
    }
}

/// Notes the failure. Returns it when the drive itself is the problem.
fn fail(prepared: &Prepared, tracker: &mut Tracker, series: &Series, file: &str, error: Fail) -> Result<(), Fail> {
    let Fail::Episode(text) = error else { return Err(error) };
    connected(prepared)?;
    tracker.status.failures.push(Failure { series: series.title.clone(), file: file.into(), error: text });
    Ok(())
}

/// The manifest and cover of one series.
struct Details {
    saved: Option<serde_json::Value>,
    json: serde_json::Map<String, serde_json::Value>,
    cover: Option<(Vec<u8>, String)>,
}

impl Details {
    fn new(saved: Option<&serde_json::Value>, series: &Series, draw_cover: &dyn Fn(&Series)) -> Self {
        let info = portable::SeriesInfo {
            id: &series.id,
            title: &series.title,
            offset: series.offset,
            category: series.category.as_deref(),
            anilist: series.anilist,
        };
        let cover = catalog::cover(series).or_else(|| {
            draw_cover(series);
            catalog::cover(series)
        });
        Self { saved: saved.cloned(), json: portable::merge_series(saved, &info), cover }
    }

    fn add(&mut self, episode: &Episode, file: &str, sha: Option<&str>) {
        let info = portable::EpisodeInfo {
            id: &episode.id,
            number: episode.number,
            size: episode.size,
            source: &episode.source,
            duration: episode.duration,
            segments: &episode.segments,
        };
        portable::merge_episode(&mut self.json, &info, file, sha);
    }

    fn save(&mut self, folder: &Path) -> std::io::Result<()> {
        if let Some((bytes, id)) = &self.cover {
            let current = self.json.get("coverId").and_then(|v| v.as_str()) == Some(id);
            if !current || !folder.join(portable::COVER).is_file() {
                match drive::replace(folder, portable::COVER, portable::COVER_STAGED, bytes) {
                    Ok(()) => {
                        self.json.insert("cover".into(), portable::COVER.into());
                        self.json.insert("coverId".into(), id.as_str().into());
                    }
                    // Only a missing picture. A real drive problem also stops the manifest below.
                    Err(e) => crate::crash_log::log("WARN", &format!("export: cannot save cover: {e}")),
                }
            }
        }
        let json = serde_json::Value::Object(self.json.clone());
        if self.saved.as_ref() == Some(&json) && folder.join(portable::MANIFEST).is_file() {
            return Ok(());
        }
        let text = serde_json::to_vec_pretty(&json)?;
        drive::replace(folder, portable::MANIFEST, portable::STAGED, &text)?;
        self.saved = Some(json);
        Ok(())
    }
}

#[derive(Default)]
pub struct ExportState {
    status: Mutex<Status>,
    retry: Mutex<Option<(PathBuf, Wanted)>>,
    cancel: Arc<AtomicBool>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn read_setting(db: &AppDatabase, key: &str) -> Result<Option<String>, String> {
    db.with_conn(|conn| {
        conn.query_row("SELECT value FROM settings WHERE key=?", [key], |r| r.get(0)).optional().map_err(|e| e.to_string())
    })
}

fn write_setting(db: &AppDatabase, key: &str, value: &str) -> Result<(), String> {
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO settings (key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [key, value],
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    destination: Option<Destination>,
    skip_watched: bool,
}

fn library_roots(db: &AppDatabase) -> Result<Vec<PathBuf>, String> {
    db.with_conn(|conn| crate::library::root_folder_paths(conn))
}

fn prepare_from_library(app: &AppHandle, root: &Path, wanted: &Wanted) -> Result<Prepared, String> {
    let db = app.state::<AppDatabase>();
    let data_dir = db.path().parent().ok_or("No data folder")?.to_path_buf();
    let library = portable::library_id(&data_dir)?;
    prepare(root, &library_roots(&db)?, wanted, &|id| {
        Ok(db.with_conn(|conn| catalog::read(conn, id))?.map(|rows| catalog::build(rows, &library, &data_dir)))
    })
}

/// Drive and disk work stays off the UI thread.
async fn blocking<T: Send + 'static>(
    app: AppHandle,
    work: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || work(&app)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_get_settings(app: AppHandle) -> Result<Settings, String> {
    blocking(app, |app| {
        let db = app.state::<AppDatabase>();
        let path = read_setting(&db, DESTINATION_KEY)?;
        let roots = library_roots(&db)?;
        Ok(Settings {
            destination: path.map(|path| destination(Path::new(&path), &roots).0),
            skip_watched: read_setting(&db, SKIP_WATCHED_KEY)?.as_deref() == Some("1"),
        })
    })
    .await
}

#[tauri::command]
pub async fn export_set_destination(app: AppHandle, path: String) -> Result<(), String> {
    blocking(app, move |app| write_setting(&app.state::<AppDatabase>(), DESTINATION_KEY, &path)).await
}

#[tauri::command]
pub async fn export_set_skip_watched(app: AppHandle, enabled: bool) -> Result<(), String> {
    blocking(app, move |app| {
        write_setting(&app.state::<AppDatabase>(), SKIP_WATCHED_KEY, if enabled { "1" } else { "0" })
    })
    .await
}

#[tauri::command]
pub async fn export_plan(app: AppHandle, path: String, picks: Vec<Pick>, skip_watched: bool) -> Result<Plan, String> {
    blocking(app, move |app| Ok(prepare_from_library(app, Path::new(&path), &wanted(&picks, skip_watched))?.plan)).await
}

#[tauri::command]
pub async fn export_start(app: AppHandle, path: String, picks: Vec<Pick>, skip_watched: bool) -> Result<(), String> {
    blocking(app, move |app| start(app, PathBuf::from(path), wanted(&picks, skip_watched))).await
}

#[tauri::command]
pub async fn export_retry(app: AppHandle) -> Result<(), String> {
    blocking(app, |app| {
        let last = lock(&app.state::<ExportState>().retry).clone();
        let (path, wanted) = last.ok_or("There is no export to retry.")?;
        start(app, path, wanted)
    })
    .await
}

#[tauri::command]
pub fn export_cancel(app: AppHandle) {
    let state = app.state::<ExportState>();
    let status = {
        let mut status = lock(&state.status);
        if status.state != State::Running {
            return;
        }
        state.cancel.store(true, Ordering::Relaxed);
        status.canceling = true;
        status.clone()
    };
    let _ = app.emit(UPDATED_EVENT, &status);
}

#[tauri::command]
pub fn export_get_status(app: AppHandle) -> Status {
    lock(&app.state::<ExportState>().status).clone()
}

fn start(app: &AppHandle, root: PathBuf, wanted: Wanted) -> Result<(), String> {
    let state = app.state::<ExportState>();
    // Claimed before the checks, so that two starts can't overlap.
    let before = {
        let mut status = lock(&state.status);
        if status.state == State::Running {
            return Err("An export is already running.".into());
        }
        let run = status.run + 1;
        let next = Status {
            run,
            state: State::Running,
            destination: root.to_string_lossy().into_owned(),
            ..Default::default()
        };
        std::mem::replace(&mut *status, next)
    };
    state.cancel.store(false, Ordering::Relaxed);
    let prepared = prepare_from_library(app, &root, &wanted).and_then(|prepared| {
        if prepared.plan.fits { Ok(prepared) } else { Err("There isn't enough free space on the drive.".into()) }
    });
    let prepared = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            *lock(&state.status) = before;
            return Err(error);
        }
    };
    *lock(&state.retry) = Some((root, prepared.retry.clone()));
    let status = {
        let mut status = lock(&state.status);
        status.total = prepared.plan.copy;
        status.present = prepared.plan.present;
        status.total_bytes = total_bytes(&prepared);
        status.clone()
    };
    let app = app.clone();
    std::thread::spawn(move || {
        crate::crash_log::log("INFO", &format!("export: copying {} episodes", status.total));
        let state = app.state::<ExportState>();
        let run_id = status.run;
        let mut publish = |status: &Status| {
            let mut next = status.clone();
            next.canceling = next.state == State::Running && state.cancel.load(Ordering::Relaxed);
            *lock(&state.status) = next.clone();
            let _ = app.emit(UPDATED_EVENT, &next);
        };
        let work = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut tracker = tracker(status, &mut publish);
            tracker.show();
            run(prepared, &Options { cancel: &state.cancel, draw_cover: &draw_cover, fault: None }, &mut tracker);
            tracker.status
        }));
        match work {
            Ok(status) => crate::crash_log::log(
                "INFO",
                &format!(
                    "export: {:?}, copied {} of {}, {} problems, {}",
                    status.state,
                    status.copied,
                    status.total,
                    status.failures.len(),
                    status.error.as_deref().unwrap_or("no drive error")
                ),
            ),
            Err(_) => publish(&Status {
                run: run_id,
                state: State::Failed,
                error: Some("The export stopped unexpectedly. Retry to continue.".into()),
                ..Default::default()
            }),
        }
    });
    Ok(())
}

fn total_bytes(prepared: &Prepared) -> u64 {
    prepared.jobs.iter().flat_map(|job| &job.copy).map(|task| task.episode.size).sum()
}

fn tracker<'a>(status: Status, publish: &'a mut dyn FnMut(&Status)) -> Tracker<'a> {
    Tracker { status, base: 0, last: Instant::now(), recent: VecDeque::new(), written: 0, publish }
}

/// The library grid keeps a frame of the first episode as a poster. Make it if the grid hasn't yet.
fn draw_cover(series: &Series) {
    #[cfg(not(windows))]
    if let Some(first) = series.episodes.iter().find(|e| !e.source.is_empty()) {
        let _ = tauri::async_runtime::block_on(crate::thumbnails::get_file_thumbnail(first.path.clone(), 184));
    }
    #[cfg(windows)]
    let _ = series;
}
