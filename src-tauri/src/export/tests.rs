//! Exports from a synthetic library into a temporary folder that stands in for the drive.

use std::collections::BTreeMap;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::*;

const MIB: usize = 1024 * 1024;

struct Fixture {
    dir: PathBuf,
    db: AppDatabase,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn contents(seed: u8, size: usize) -> Vec<u8> {
    (0..size).map(|i| (i / 7) as u8 ^ (i >> 13) as u8 ^ seed).collect()
}

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("kinokoi-export-{}", uuid::Uuid::new_v4()));
        for name in ["data/anilist-covers", "videos", "usb"] {
            fs::create_dir_all(dir.join(name)).unwrap();
        }
        let db = AppDatabase::open_in(dir.join("data")).unwrap();
        let fixture = Self { dir, db };
        fixture.sql("INSERT INTO root_folders(id,path) VALUES(1,?)", &[&fixture.videos().to_string_lossy()]);
        fixture
    }

    fn videos(&self) -> PathBuf {
        self.dir.join("videos")
    }

    fn usb(&self) -> PathBuf {
        self.dir.join("usb")
    }

    fn sql(&self, sql: &str, values: &[&dyn rusqlite::ToSql]) {
        self.db.with_conn(|c| c.execute(sql, values).map_err(|e| e.to_string())).unwrap();
    }

    fn series(&self, id: i64, title: &str) {
        self.sql(
            "INSERT INTO anime(id,title,title_key,category_id) VALUES(?1,?2,?3,1)",
            &[&id, &title, &format!("{id} {title}")],
        );
    }

    /// `path` is relative to the library folder.
    fn episode(&self, id: i64, series: i64, path: &str, number: Option<f64>, data: &[u8]) {
        let file = self.videos().join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, data).unwrap();
        let name = file.file_name().unwrap().to_string_lossy().into_owned();
        self.sql(
            "INSERT INTO episodes(id,anime_id,root_folder_id,path,relative_path,file_name,file_type,episode_number,size,duration_seconds)
             VALUES(?1,?2,1,?3,?4,?5,'mkv',?6,?7,1440)",
            &[&id, &series, &file.to_string_lossy(), &path, &name, &number, &(data.len() as i64)],
        );
    }

    /// A series of small episodes with row ids 1 to `count`.
    fn show(&self, count: i64) {
        self.series(1, "Show");
        for n in 1..=count {
            self.episode(n, 1, &format!("Show - {n:02}.mkv"), Some(n as f64), &contents(n as u8, 1000 + n as usize));
        }
    }

    fn load(&self, id: i64) -> Result<Option<Series>, String> {
        let data = self.dir.join("data");
        let library = portable::library_id(&data)?;
        Ok(self.db.with_conn(|c| catalog::read(c, id))?.map(|rows| catalog::build(rows, &library, &data)))
    }

    fn prepare(&self, wanted: Wanted) -> Prepared {
        prepare(&self.usb(), &[self.videos()], &wanted, &|id| self.load(id)).unwrap()
    }

    fn run(&self, wanted: Wanted, fault: Option<(u64, i32)>) -> Status {
        self.run_with(self.prepare(wanted), fault, &AtomicBool::new(false), &mut |_| {})
    }

    fn run_with(
        &self,
        prepared: Prepared,
        fault: Option<(u64, i32)>,
        cancel: &AtomicBool,
        publish: &mut dyn FnMut(&Status),
    ) -> Status {
        let status = Status {
            total: prepared.plan.copy,
            total_bytes: total_bytes(&prepared),
            state: State::Running,
            ..Default::default()
        };
        let mut tracker = tracker(status, publish);
        run(prepared, &Options { cancel, draw_cover: &|_| {}, fault }, &mut tracker);
        tracker.status
    }

    fn manifest(&self, folder: &str) -> Value {
        serde_json::from_slice(&fs::read(self.usb().join(folder).join(".series.json")).unwrap()).unwrap()
    }

    /// Every file on the drive with its digest.
    fn files(&self) -> BTreeMap<String, String> {
        snapshot(&self.usb())
    }
}

fn snapshot(root: &Path) -> BTreeMap<String, String> {
    walkdir::WalkDir::new(root)
        .into_iter()
        .map(Result::unwrap)
        .filter(|e| e.file_type().is_file())
        .map(|e| {
            let name = e.path().strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            (name, digest(&fs::read(e.path()).unwrap()))
        })
        .collect()
}

fn digest(data: &[u8]) -> String {
    portable::hex(&Sha256::digest(data))
}

fn all(id: i64) -> Wanted {
    vec![(id, Select::All)]
}

fn copies(prepared: &Prepared) -> Vec<i64> {
    prepared.jobs.iter().flat_map(|j| &j.copy).map(|t| t.episode.row).collect()
}

#[test]
fn remaining_follows_the_acceptance_example() {
    let f = Fixture::new();
    f.show(12);
    f.sql("UPDATE episodes SET watched=1 WHERE id IN (1,3,4,5,9)", &[]);
    f.sql("UPDATE episodes SET position_seconds=300 WHERE id=6", &[]);
    f.run(vec![(1, Select::Rows(vec![7]))], None);
    let remaining = |skip_watched| f.prepare(vec![(1, Select::Remaining { skip_watched })]);
    assert_eq!(copies(&remaining(false)), [6, 8, 9, 10, 11, 12]);
    assert_eq!(copies(&remaining(true)), [6, 8, 10, 11, 12]);
    assert_eq!(remaining(false).plan.present, 1);
    assert_eq!(remaining(false).plan.series[0].from.as_deref(), Some("episode 6"));
    assert_eq!(copies(&f.prepare(all(1))), [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12]);
}

#[test]
fn remaining_starts_where_the_phone_would() {
    let f = Fixture::new();
    f.show(12);
    let mut list = f.load(1).unwrap().unwrap().episodes;
    let rows = |list: &[Episode], skip| -> Vec<i64> {
        catalog::remaining(list, skip).iter().map(|&i| list[i].row).collect()
    };
    assert_eq!(rows(&list, false).len(), 12);
    // The last played one wins, including a rewatch.
    for e in &mut list[..5] {
        e.watched = true;
    }
    (list[2].watched, list[2].position, list[2].updated, list[5].updated) = (false, 90.0, 5, 2);
    assert_eq!(rows(&list, true), [3, 6, 7, 8, 9, 10, 11, 12]);
    (list[2].watched, list[2].updated, list[5].updated) = (true, 0, 0);
    list[4].updated = 9;
    assert_eq!(catalog::current(&list), 5);
    list[4].updated = 0;
    list[0].updated = 9;
    assert_eq!(catalog::current(&list), 5);
    // A finished series starts over.
    for e in &mut list {
        (e.watched, e.updated) = (true, 0);
    }
    assert_eq!(rows(&list, false).len(), 12);
    assert!(rows(&[], false).is_empty());
}

#[test]
fn writes_the_portable_format() {
    let f = Fixture::new();
    f.series(1, "Fate/stay: Night?");
    let data = contents(1, 3 * MIB + 17);
    f.episode(1, 1, "a/Fate - 49.mkv", Some(49.0), &data);
    f.episode(2, 1, "a/Special.mkv", None, b"special");
    f.sql("UPDATE anime SET tracker_offset=48, anilist_id=77, anilist_cover_path='anilist-covers/77.jpg'", &[]);
    f.sql(
        "INSERT INTO episode_op_ed_segments(episode_id,kind,status,start_sec,end_sec)
         VALUES(1,'op','matched',92.5,182.0),(1,'ed','pending',1320,1410)",
        &[],
    );
    let cover = [&[0xff, 0xd8, 0xff][..], b"picture"].concat();
    fs::write(f.dir.join("data/anilist-covers/77.jpg"), &cover).unwrap();
    let library = snapshot(&f.videos());

    let status = f.run(all(1), None);
    assert_eq!((status.state, status.copied, status.safe), (State::Done, 2, true), "{status:?}");
    assert_eq!(status.bytes, status.total_bytes);
    let folder = "Fate_stay_ Night_";
    let files = f.files();
    let names: Vec<_> = files.keys().map(|n| n.strip_prefix(&format!("{folder}/")).unwrap()).collect();
    assert_eq!(names, [".cover.jpg", ".series.json", "Fate - 49.mkv", "Special.mkv"]);
    assert_eq!(files[&format!("{folder}/Fate - 49.mkv")], digest(&data));
    assert_eq!(files[&format!("{folder}/.cover.jpg")], digest(&cover));

    let id = format!("{}:1", portable::library_id(&f.dir.join("data")).unwrap());
    let series = f.load(1).unwrap().unwrap();
    let manifest = f.manifest(folder);
    assert_eq!(manifest["coverId"].as_str().unwrap().len(), 64);
    let mut plain = manifest.clone();
    plain.as_object_mut().unwrap().remove("coverId");
    assert_eq!(
        plain,
        json!({
            "version": 1, "seriesId": id, "title": "Fate/stay: Night?", "episodeOffset": 48,
            "category": "Ongoing", "anilistId": 77, "cover": ".cover.jpg",
            "episodes": [
                {"episodeId": format!("{id}#49"), "file": "Fate - 49.mkv", "number": 49, "size": data.len(),
                 "sha256": digest(&data), "source": series.episodes[0].source, "duration": 1440,
                 "segments": [{"kind": "op", "start": 92.5, "end": 182.0}]},
                {"episodeId": format!("{id}#~Special"), "file": "Special.mkv", "size": 7,
                 "sha256": digest(b"special"), "source": series.episodes[1].source, "duration": 1440},
            ],
        })
    );
    assert_eq!(snapshot(&f.videos()), library, "the library must stay as it was");
}

#[test]
fn repeat_export_copies_only_what_is_missing_and_refreshes_details() {
    let f = Fixture::new();
    f.show(2);
    f.run(all(1), None);
    // The user renamed the folder, another app added fields, and a file is only on the drive.
    fs::rename(f.usb().join("Show"), f.usb().join("Renamed")).unwrap();
    fs::write(f.usb().join("Renamed/Extra.mkv"), b"extra").unwrap();
    let mut manifest = f.manifest("Renamed");
    manifest["future"] = json!({"a": [1, 2.5]});
    manifest["episodes"][0]["note"] = json!("mine");
    manifest["episodes"].as_array_mut().unwrap().push(json!({"file": "Extra.mkv", "number": 99}));
    fs::write(f.usb().join("Renamed/.series.json"), manifest.to_string()).unwrap();
    let before = f.files();

    f.episode(3, 1, "Show - 03.mkv", Some(3.0), b"three");
    f.sql("UPDATE anime SET title='Show Renamed', tracker_offset=12", &[]);
    f.sql(
        "INSERT INTO episode_op_ed_segments(episode_id,kind,status,start_sec,end_sec) VALUES(1,'op','matched',1,90)",
        &[],
    );
    let plan = f.prepare(all(1)).plan;
    assert_eq!((plan.copy, plan.present, plan.bytes), (1, 2, 5));
    let status = f.run(all(1), None);
    assert_eq!((status.state, status.copied), (State::Done, 1));

    let after = f.manifest("Renamed");
    assert_eq!(after["future"], manifest["future"]);
    assert_eq!(after["title"], "Show Renamed");
    assert_eq!(after["episodeOffset"], 12);
    let entries = after["episodes"].as_array().unwrap();
    assert_eq!(entries.len(), 4);
    assert_eq!(entries[0]["note"], "mine");
    assert_eq!(entries[0]["sha256"], manifest["episodes"][0]["sha256"]);
    assert_eq!(entries[0]["segments"], json!([{"kind": "op", "start": 1.0, "end": 90.0}]));
    assert_eq!(entries[2], json!({"file": "Extra.mkv", "number": 99}));
    let files = f.files();
    assert_eq!(files.len(), before.len() + 1);
    for (name, hash) in before.iter().filter(|(name, _)| name.ends_with(".mkv")) {
        assert_eq!(&files[name], hash);
    }

    // Nothing new: the drive isn't written at all.
    let time = || fs::metadata(f.usb().join("Renamed/.series.json")).unwrap().modified().unwrap();
    let written = time();
    let status = f.run(all(1), None);
    assert_eq!((status.state, status.copied, status.safe), (State::Done, 0, true));
    assert_eq!(time(), written);
}

#[test]
fn interrupted_copy_resumes_and_repairs_a_damaged_partial() {
    let f = Fixture::new();
    f.series(1, "Show");
    let data = contents(3, 40 * MIB + 5);
    f.episode(1, 1, "Show - 01.mkv", Some(1.0), &data);
    // A partial with zeros at the end and one flipped bit, as a pulled drive could leave it.
    let source = f.load(1).unwrap().unwrap().episodes[0].source.clone();
    let partial = f.usb().join("Show").join(portable::partial(&source));
    fs::create_dir_all(f.usb().join("Show")).unwrap();
    let mut left = data[..20 * MIB + 100].to_vec();
    left[17 * MIB..].fill(0);
    left[9 * MIB + 3] ^= 1;
    fs::write(&partial, &left).unwrap();
    let plan = f.prepare(all(1)).plan;
    assert_eq!(plan.bytes, (data.len() - left.len()) as u64);

    let status = f.run(all(1), None);
    assert_eq!(status.state, State::Done, "{status:?}");
    assert_eq!(digest(&fs::read(f.usb().join("Show/Show - 01.mkv")).unwrap()), digest(&data));
    assert_eq!(f.manifest("Show")["episodes"][0]["sha256"], digest(&data));
    assert!(!partial.exists());
}

#[test]
fn a_resumed_copy_only_writes_the_rest() {
    let f = Fixture::new();
    f.series(1, "Show");
    let data = contents(5, 20 * MIB);
    f.episode(1, 1, "Show - 01.mkv", Some(1.0), &data);
    let episode = f.load(1).unwrap().unwrap().episodes[0].clone();
    let folder = f.usb().join("Show");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join(portable::partial(&episode.source)), &data[..17 * MIB]).unwrap();
    let mut written = Vec::new();
    let cancel = AtomicBool::new(false);
    let sha = copy::copy(&episode, &folder, "Show - 01.mkv", &cancel, &mut |at, new| {
        written.extend(new.then_some(at));
        Ok(())
    })
    .unwrap();
    // Whole 8 MiB chunks are kept, as on Android.
    assert_eq!(written, (17..=20).map(|n| n * MIB as u64).collect::<Vec<_>>());
    assert_eq!(sha, digest(&data));
}

#[test]
fn canceling_keeps_the_partial_file() {
    let f = Fixture::new();
    f.series(1, "Show");
    f.episode(1, 1, "Show - 01.mkv", Some(1.0), &contents(5, 12 * MIB));
    let episode = f.load(1).unwrap().unwrap().episodes[0].clone();
    let cancel = AtomicBool::new(false);
    let result = copy::copy(&episode, &f.usb(), "Show - 01.mkv", &cancel, &mut |at, _| {
        cancel.store(at >= 9 * MIB as u64, Ordering::Relaxed);
        Ok(())
    });
    assert_eq!(result, Err(Fail::Canceled));
    assert_eq!(fs::metadata(f.usb().join(portable::partial(&episode.source))).unwrap().len(), 9 * MIB as u64);
    assert!(!f.usb().join("Show - 01.mkv").exists());
}

#[cfg(unix)]
#[test]
fn a_full_drive_stops_and_retry_continues() {
    let f = Fixture::new();
    f.series(1, "Show");
    for n in 1..=3 {
        f.episode(n, 1, &format!("Show - 0{n}.mkv"), Some(n as f64), &contents(n as u8, 10 * MIB));
    }
    let prepared = f.prepare(all(1));
    let retry = prepared.retry.clone();
    let cancel = AtomicBool::new(false);
    let status = f.run_with(prepared, Some((19 * MIB as u64, libc::ENOSPC)), &cancel, &mut |_| {});
    assert_eq!((status.state, status.copied), (State::Failed, 1));
    assert_eq!(status.error.as_deref(), Some(copy::FULL));
    assert_eq!(f.manifest("Show")["episodes"].as_array().unwrap().len(), 1);
    // Watching an episode meanwhile doesn't change what Retry copies.
    f.sql("UPDATE episodes SET watched=1", &[]);
    let status = f.run(retry, None);
    assert_eq!((status.state, status.copied), (State::Done, 2));
    assert_eq!(f.files().keys().filter(|n| n.ends_with(".part")).count(), 0);
}

#[cfg(unix)]
#[test]
fn one_failure_does_not_stop_the_rest_but_a_lost_drive_does() {
    let f = Fixture::new();
    f.show(3);
    let prepared = f.prepare(all(1));
    fs::write(f.videos().join("Show - 02.mkv"), b"replaced since").unwrap();
    let status = f.run_with(prepared, None, &AtomicBool::new(false), &mut |_| {});
    assert_eq!((status.state, status.copied, status.failures.len()), (State::Done, 2, 1));
    assert!(status.failures[0].error.contains("changed on this PC"));
    assert_eq!(status.bytes, status.total_bytes);

    f.episode(4, 1, "Show - 04.mkv", Some(4.0), b"four");
    let status = f.run(vec![(1, Select::Rows(vec![4]))], Some((1, libc::EIO)));
    assert_eq!((status.state, status.error.as_deref()), (State::Failed, Some(copy::GONE)));

    let prepared = f.prepare(all(1));
    fs::rename(f.usb(), f.dir.join("pulled")).unwrap();
    let status = f.run_with(prepared, None, &AtomicBool::new(false), &mut |_| {});
    assert_eq!((status.state, status.safe), (State::Failed, false));
    assert!(!f.usb().exists(), "must not recreate the folder of a lost drive");

    let mut prepared = {
        fs::rename(f.dir.join("pulled"), f.usb()).unwrap();
        f.prepare(all(1))
    };
    // Another file system at the same path, as after an unmount.
    prepared.volume.id ^= 1;
    let before = f.files();
    let status = f.run_with(prepared, None, &AtomicBool::new(false), &mut |_| {});
    assert_eq!((status.state, status.error.as_deref()), (State::Failed, Some(copy::GONE)));
    assert_eq!(f.files(), before);
}

#[test]
fn name_clashes_keep_both() {
    let f = Fixture::new();
    f.series(1, "Fate/Zero");
    f.series(2, "Fate:Zero");
    f.series(3, "Loose");
    f.series(4, "Newer");
    f.episode(1, 1, "a/E - 01.mkv", Some(1.0), b"first");
    // The same name again in one series, differing by case, and another season.
    f.episode(2, 1, "b/e - 01.mkv", Some(1.0), b"second one");
    f.episode(3, 2, "c/E - 01.mkv", Some(1.0), b"third");
    f.episode(4, 3, "d/L - 01.mkv", Some(1.0), b"loose");
    f.episode(5, 4, "e/N - 01.mkv", Some(1.0), b"newer");
    // A folder without a manifest is reused, with a different release in it.
    fs::create_dir_all(f.usb().join("LOOSE")).unwrap();
    fs::write(f.usb().join("LOOSE/l - 01.MKV"), b"another release").unwrap();
    // A manifest from a later version isn't touched.
    fs::create_dir_all(f.usb().join("Newer")).unwrap();
    fs::write(f.usb().join("Newer/.series.json"), r#"{"version":2}"#).unwrap();
    let before = f.files();
    let wanted: Wanted = (1..=4).map(|id| (id, Select::All)).collect();
    let status = f.run(wanted.clone(), None);
    assert_eq!((status.state, status.copied), (State::Done, 5), "{status:?}");

    let files = f.files();
    for (name, hash) in &before {
        assert_eq!(&files[name], hash);
    }
    let series = |id| f.load(id).unwrap().unwrap();
    let other = |id, row: usize| portable::other_release(&series(id).episodes[row].name, &series(id).episodes[row].source);
    assert_eq!(files["Fate_Zero/E - 01.mkv"], digest(b"first"));
    assert_eq!(files[&format!("Fate_Zero/{}", other(1, 1))], digest(b"second one"));
    assert_eq!(files[&format!("{}/E - 01.mkv", portable::taken("Fate_Zero", &series(2).id))], digest(b"third"));
    assert_eq!(files[&format!("LOOSE/{}", other(3, 0))], digest(b"loose"));
    assert_eq!(files[&format!("{}/N - 01.mkv", portable::taken("Newer", &series(4).id))], digest(b"newer"));
    // Shared numbers fall back to the file name.
    let ids: Vec<_> = series(1).episodes.iter().map(|e| e.id.clone()).collect();
    assert_eq!(ids, [format!("{}#~E - 01", series(1).id), format!("{}#~e - 01", series(1).id)]);

    let again = f.run(wanted, None);
    assert_eq!((again.state, again.copied), (State::Done, 0));
    assert_eq!(f.files(), files);
}

#[test]
fn recovers_a_manifest_that_was_being_replaced() {
    let f = Fixture::new();
    f.show(1);
    f.run(all(1), None);
    let show = f.usb().join("Show");
    let mut manifest = f.manifest("Show");
    manifest["future"] = json!(true);
    fs::write(show.join(".series.tmp"), manifest.to_string()).unwrap();
    fs::remove_file(show.join(".series.json")).unwrap();
    f.episode(2, 1, "Show - 02.mkv", Some(2.0), b"two");
    f.run(all(1), None);
    let manifest = f.manifest("Show");
    assert_eq!(manifest["future"], true);
    assert_eq!(manifest["episodes"].as_array().unwrap().len(), 2);
    assert!(!show.join(".series.tmp").exists());
}

#[test]
fn reports_what_cannot_be_exported() {
    let f = Fixture::new();
    f.show(2);
    fs::remove_file(f.videos().join("Show - 02.mkv")).unwrap();
    let plan = f.prepare(all(1)).plan;
    assert_eq!(plan.copy, 1);
    assert_eq!(plan.series[0].problems, ["1 file isn't available on this PC right now."]);
    let status = f.run(all(1), None);
    assert_eq!((status.state, status.copied, status.failures.len()), (State::Done, 1, 1));

    let overlap = |path: &Path| destination(path, &[f.videos()]).0.problem.is_some();
    assert!(overlap(&f.videos()));
    assert!(overlap(&f.dir));
    assert!(!overlap(&f.usb()));
    assert!(overlap(&f.dir.join("nowhere")));
}

#[test]
fn checks_free_space_and_the_fat32_limit_first() {
    let f = Fixture::new();
    f.show(2);
    let big = fs::File::options().write(true).open(f.videos().join("Show - 01.mkv")).unwrap();
    big.set_len(FAT32_MAX + 1).unwrap();
    let plan = |free, fat32| {
        let (info, volume) = destination(&f.usb(), &[f.videos()]);
        let volume = volume::Volume { free, fat32, ..volume.unwrap() };
        prepare_on(&f.usb(), info, Some(volume), &all(1), &|id| f.load(id)).unwrap().plan
    };
    let size = FAT32_MAX + 1 + 1002;
    let exact = plan(size + RESERVE, false);
    assert_eq!((exact.copy, exact.bytes, exact.fits), (2, size, true));
    assert!(!plan(size + RESERVE - 1, false).fits);
    // Only the large file is left out.
    let fat = plan(size + RESERVE, true);
    assert_eq!((fat.copy, fat.bytes), (1, 1002));
    assert_eq!(fat.series[0].problems, [format!("Show - 01.mkv: {}", copy::TOO_LARGE)]);
    #[cfg(unix)]
    assert_eq!(drive_error(&std::io::Error::from_raw_os_error(libc::EFBIG)), Fail::Episode(copy::TOO_LARGE.into()));
}

/// The Android app merges by these ids, so they must equal what the phone feed serves.
#[cfg(target_os = "linux")]
#[test]
fn ids_match_the_node_catalog() {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("skipped: node isn't installed");
        return;
    }
    let f = Fixture::new();
    f.series(1, "Shōw \"quoted\"");
    f.series(2, "Other");
    f.episode(1, 1, "a/Shōw \"1\" - 01.mkv", Some(1.0), b"one");
    f.episode(2, 1, "a/Show - 12.5.mkv", Some(12.5), b"half");
    f.episode(3, 1, "a/Show - 02.mkv", Some(2.0), b"two");
    f.episode(4, 1, "a/Show OVA - 02.mkv", Some(2.0), b"ova");
    f.episode(5, 1, "a/Movie.part.1.mkv", None, b"movie");
    // The feed doesn't list this format, so it doesn't make number 1 ambiguous.
    f.episode(6, 1, "a/Show - 01.vob", Some(1.0), b"vob");
    f.episode(7, 2, "b/Other - 01.mkv", Some(1.0), b"other");
    f.sql("UPDATE anime SET tracker_offset=3, anilist_id=5, anilist_cover_path='anilist-covers/5.png' WHERE id=1", &[]);
    f.sql(
        "INSERT INTO episode_op_ed_segments(episode_id,kind,status,start_sec,end_sec)
         VALUES(1,'op','matched',10.5,99),(3,'op','matched',9,8),(4,'ed','pending',1,2)",
        &[],
    );
    fs::write(f.dir.join("data/anilist-covers/5.png"), [&[0x89, b'P', b'N', b'G'][..], b"image"].concat()).unwrap();
    let module = Path::new(env!("CARGO_MANIFEST_DIR")).join("../android/pc-library.mjs");
    let script = "const {browse} = await import(process.argv[1]);
        console.log(JSON.stringify((await browse(process.argv[2])).payload))";
    let output = std::process::Command::new("node")
        .args(["--no-warnings", "--input-type=module", "-e", script])
        .args([&module, f.db.path()])
        .current_dir(&f.dir)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let feed: Value = serde_json::from_slice(&output.stdout).unwrap();
    let files = feed["files"].as_array().unwrap();
    assert_eq!(files.len(), 6);
    let mut checked = 0;
    for id in [1, 2] {
        let series = f.load(id).unwrap().unwrap();
        let theirs = feed["series"].as_array().unwrap().iter().find(|s| s["id"] == series.id).unwrap();
        assert_eq!(theirs["series"], series.title);
        assert_eq!(theirs["offset"], series.offset);
        assert_eq!(theirs["category"], json!(series.category));
        assert_eq!(theirs.get("poster").and_then(Value::as_str), catalog::cover(&series).as_ref().map(|c| c.1.as_str()));
        for episode in series.episodes.iter().filter(|e| e.row != 6) {
            let file = files.iter().find(|x| x["id"] == episode.source).expect("same source id");
            assert_eq!(file["episodeId"], episode.id);
            assert_eq!(file["seriesId"], series.id);
            assert_eq!(file["size"], episode.size);
            let segments = file.get("segments").and_then(Value::as_array).cloned().unwrap_or_default();
            assert_eq!(segments.len(), episode.segments.len());
            for (a, b) in segments.iter().zip(&episode.segments) {
                assert_eq!(a["kind"], b["kind"]);
                assert_eq!(a["start"].as_f64(), b["start"].as_f64());
                assert_eq!(a["end"].as_f64(), b["end"].as_f64());
            }
            checked += 1;
        }
    }
    assert_eq!(checked, 6);
}

#[test]
fn offline_sync_round_trip_and_rewatch() {
    let f = Fixture::new();
    f.show(1);
    f.run(all(1), None);
    f.sql("UPDATE episodes SET watched=1,position_seconds=1440 WHERE id=1", &[]);
    let path = f.usb().join(".kinokoi-progress.json");
    let sync = || assert_eq!(progress::sync(&f.db, &f.usb()).unwrap(), 1);
    sync();
    let mut data: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let series = f.load(1).unwrap().unwrap();
    let ep = &mut data["episodes"][&series.episodes[0].id];
    assert_eq!(ep["watched"], true);
    let stamp = ep["updated"].as_i64().unwrap() + 1;
    *ep = json!({"updated":stamp,"position":89,"duration":1440,"watched":false});
    data["categories"][&series.id] = json!({"updated":stamp,"name":"Rewatch"});
    fs::write(&path, data.to_string()).unwrap();
    sync();
    let after = f.load(1).unwrap().unwrap();
    assert_eq!(after.category.as_deref(), Some("Rewatch"));
    assert_eq!(after.episodes[0].position, 89.);
    assert!(!after.episodes[0].watched);
    f.run(all(1), None);
    f.sql("UPDATE episodes SET watched=0,position_seconds=0,last_watched_at=NULL", &[]);
    sync();
    let out: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(out["episodes"][&series.episodes[0].id]["position"], 0.);
    fs::write(&path, "broken").unwrap();
    assert!(progress::sync(&f.db, &f.usb()).is_err());
    assert_eq!(fs::read_to_string(path).unwrap(), "broken");
}
