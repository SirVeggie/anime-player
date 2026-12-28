use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::params;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde_json::{json, Value};
use tauri::async_runtime::block_on;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::{sleep, timeout};
use tokio_rustls::{client::TlsStream, TlsConnector};

use super::files::{hex, sha256};
use super::relay::Status;
use super::service::{Detection, Host, ScoreAnswer};
use super::{lock, Phone};
use crate::anilist::PhoneScore;

const MIB8: usize = 8 * 1024 * 1024;

/// Stands in for the app. Trashing moves into a folder.
struct FakeHost {
    bin: PathBuf,
    trashed: Mutex<Vec<PathBuf>>,
    refuse: Mutex<Option<PathBuf>>,
    jobs: Mutex<HashMap<i64, bool>>,
    started: AtomicUsize,
    /// What AniList has, or how asking it fails.
    score: Mutex<Result<PhoneScore, String>>,
}

impl Host for FakeHost {
    fn detect(&self, anime: i64, _: &str) -> Result<(), String> {
        self.started.fetch_add(1, Ordering::SeqCst);
        lock(&self.jobs).insert(anime, true);
        Ok(())
    }
    fn detection(&self, anime: i64) -> Option<Detection> {
        lock(&self.jobs).get(&anime).map(|running| match running {
            true => Detection::Running("Fingerprinting 1/2".into()),
            false => Detection::Done,
        })
    }
    fn trash(&self, path: &Path) -> Result<(), String> {
        if lock(&self.refuse).as_deref() == Some(path) {
            return Err("in use".into());
        }
        fs::rename(path, self.bin.join(path.file_name().unwrap())).map_err(|e| e.to_string())?;
        lock(&self.trashed).push(path.into());
        Ok(())
    }
    fn score(&self, _: i64, change: Option<f64>) -> ScoreAnswer<'_> {
        Box::pin(async move {
            let mut score = lock(&self.score);
            if let (Some(change), Ok(PhoneScore::Ready(now))) = (change, &mut *score) {
                *now = Some(change).filter(|score| *score > 0.0);
            }
            match &*score {
                Ok(PhoneScore::Ready(now)) => Ok(PhoneScore::Ready(*now)),
                Ok(PhoneScore::SignedOut) => Ok(PhoneScore::SignedOut),
                Ok(PhoneScore::Unlinked) => Ok(PhoneScore::Unlinked),
                Err(error) => Err(error.clone()),
            }
        })
    }
    fn library_changed(&self) {}
    fn phones_changed(&self) {}
}

struct Fixture {
    dir: PathBuf,
    root: PathBuf,
    phone: Arc<Phone>,
    host: Arc<FakeHost>,
    _db: crate::db::AppDatabase,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Dropping the phone right after this ends its tasks.
        let _ = fs::remove_dir_all(&self.dir);
    }
}

impl Fixture {
    fn new() -> Self {
        Self::with_site("http://127.0.0.1:9")
    }

    fn with_site(site: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("kinokoi-phone-{}", super::files::random_hex(8).unwrap()));
        let root = dir.join("videos");
        let bin = dir.join("bin");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&bin).unwrap();
        let db = crate::db::AppDatabase::open_in(dir.join("data")).unwrap();
        let host = Arc::new(FakeHost {
            bin,
            trashed: Mutex::default(),
            refuse: Mutex::default(),
            jobs: Mutex::default(),
            started: AtomicUsize::new(0),
            score: Mutex::new(Ok(PhoneScore::Ready(None))),
        });
        let phone = Phone::new(db.path().clone(), "Test PC".into(), site.into(), host.clone()).unwrap();
        let fixture = Self { dir, root, phone, host, _db: db };
        // Any free port, so tests don't meet each other or a running app.
        fixture.phone.save_setting(super::PORT_KEY, "0").unwrap();
        fixture.sql("INSERT INTO root_folders(id,path) VALUES(1,?1)", params![fixture.root.to_str()]);
        fixture
    }

    fn sql(&self, sql: &str, values: impl rusqlite::Params) {
        super::catalog::write(&self.phone.database).unwrap().execute(sql, values).unwrap();
    }

    fn series(&self, id: i64, title: &str) {
        self.sql("INSERT INTO anime(id,title,title_key,category_id) VALUES(?1,?2,?2,1)", params![id, title]);
    }

    fn episode(&self, id: i64, anime: i64, path: &Path, number: Option<f64>) {
        self.sql(
            "INSERT INTO episodes(id,anime_id,root_folder_id,path,relative_path,file_name,file_type,episode_number)
             VALUES(?1,?2,1,?3,'',?4,'mkv',?5)",
            params![id, anime, path.to_str(), path.file_name().unwrap().to_str(), number],
        );
    }

    fn video(&self, name: &str, data: &[u8]) -> PathBuf {
        let path = self.root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, data).unwrap();
        path
    }

    fn port(&self) -> u16 {
        self.phone.setting(super::PORT_KEY).unwrap().unwrap().parse().unwrap()
    }

    async fn start(&self) -> Pin {
        self.phone.set_enabled(true).await.unwrap();
        self.pin().await
    }

    async fn pin(&self) -> Pin {
        Pin(self.phone.running.lock().await.as_ref().unwrap().identity.fingerprint.clone())
    }

    /// Connects as a phone that is already paired.
    async fn paired(&self) -> Client {
        let pin = self.start().await;
        let (_, token) = self.phone.service.add_device("Phone".into()).unwrap();
        let mut client = pin.connect(self.port()).await;
        client.token = Some(token);
        client
    }
}

/// Accepts exactly one certificate, like the phone.
#[derive(Clone, Debug)]
struct Pin(String);

impl ServerCertVerifier for Pin {
    fn verify_server_cert(
        &self,
        cert: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if hex(&sha256(cert)) == self.0 {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("wrong certificate".into()))
        }
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let known = rustls::crypto::ring::default_provider().signature_verification_algorithms;
        rustls::crypto::verify_tls12_signature(message, cert, signed, &known)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let known = rustls::crypto::ring::default_provider().signature_verification_algorithms;
        rustls::crypto::verify_tls13_signature(message, cert, signed, &known)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider().signature_verification_algorithms.supported_schemes()
    }
}

trait Wire: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Wire for T {}

impl Pin {
    async fn over(&self, stream: impl Wire + 'static) -> std::io::Result<Client> {
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(self.clone()))
            .with_no_client_auth();
        let name = ServerName::try_from("ignored.example").unwrap();
        let stream: Box<dyn Wire> = Box::new(stream);
        let tls = TlsConnector::from(Arc::new(config)).connect(name, stream).await?;
        Ok(Client { tls, token: None })
    }

    async fn connect(&self, port: u16) -> Client {
        self.over(TcpStream::connect(("127.0.0.1", port)).await.unwrap()).await.unwrap()
    }
}

struct Client {
    tls: TlsStream<Box<dyn Wire>>,
    token: Option<String>,
}

#[derive(Debug)]
struct Reply {
    status: u16,
    head: String,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().find_map(|line| {
            let (key, value) = line.split_once(": ")?;
            key.eq_ignore_ascii_case(name).then(|| value.to_string())
        })
    }
}

impl Client {
    async fn send(&mut self, request: &[u8]) -> std::io::Result<Reply> {
        self.tls.write_all(request).await?;
        self.tls.flush().await?;
        let mut data = Vec::new();
        let mut part = vec![0; 64 * 1024];
        loop {
            let n = self.tls.read(&mut part).await?;
            if n == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            data.extend_from_slice(&part[..n]);
            let Some(end) = data.windows(4).position(|w| w == b"\r\n\r\n") else { continue };
            let head = String::from_utf8(data[..end].to_vec()).unwrap();
            let mut reply = Reply { status: head[9..12].parse().unwrap(), head, body: data[end + 4..].to_vec() };
            let length: usize = reply.header("content-length").unwrap().parse().unwrap();
            while reply.body.len() < length {
                let n = self.tls.read(&mut part).await?;
                if n == 0 {
                    return Err(std::io::ErrorKind::UnexpectedEof.into());
                }
                reply.body.extend_from_slice(&part[..n]);
            }
            assert_eq!(reply.body.len(), length);
            return Ok(reply);
        }
    }

    async fn call(&mut self, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> Reply {
        let mut request = format!("{method} /pc/{path} HTTP/1.1\r\nHost: pc\r\nContent-Length: {}\r\n", body.len());
        if let Some(token) = &self.token {
            request += &format!("Authorization: Bearer {token}\r\n");
        }
        for (key, value) in headers {
            request += &format!("{key}: {value}\r\n");
        }
        self.send((request + "\r\n" + body).as_bytes()).await.unwrap()
    }

    async fn get(&mut self, path: &str) -> Reply {
        self.call("GET", path, &[], "").await
    }

    async fn pair(&mut self, code: &str) -> Reply {
        let body = json!({"code": code, "name": "My\u{7} phone"}).to_string();
        self.call("POST", "pair", &[], &body).await
    }
}

fn wrong() -> String {
    "0".repeat(32)
}

#[test]
fn pairing_codes_work_once_expire_and_stop_guessing() {
    let f = Fixture::new();
    block_on(async {
        let pin = f.start().await;
        let service = &f.phone.service;
        let mut client = pin.connect(f.port()).await;

        let code = service.new_code().unwrap();
        let reply = client.pair(&code).await;
        assert_eq!(reply.status, 200);
        let answer = reply.json();
        assert_eq!(answer["name"], "Test PC");
        let token = answer["token"].as_str().unwrap().to_string();
        assert!(super::files::is_hex(&token, 64));
        assert_eq!(client.pair(&code).await.status, 403, "used");

        // The device is there, and its token isn't stored.
        let device = &service.devices()[0];
        assert_eq!(device.name, "My phone");
        assert_eq!(device.id, answer["device"]);
        let stored = fs::read(&f.phone.database).unwrap();
        let holds = |text: &str| stored.windows(text.len()).any(|w| w == text.as_bytes());
        assert!(holds(&hex(&sha256(token.as_bytes()))) && !holds(&token));

        client.token = Some(token);
        let hello = client.get("hello").await.json();
        assert_eq!((&hello["name"], &hello["manage"]), (&json!("Test PC"), &json!(true)));
        assert!(hello["addresses"].is_array());

        let code = service.new_code().unwrap();
        service.expire_codes();
        assert_eq!(client.pair(&code).await.status, 403, "expired");

        let (first, second) = (service.new_code().unwrap(), service.new_code().unwrap());
        for _ in 0..4 {
            assert_eq!(client.pair(&wrong()).await.status, 403);
        }
        assert_eq!(client.pair(&first).await.status, 200, "four failures are fine");
        for _ in 0..4 {
            assert_eq!(client.pair(&wrong()).await.status, 403);
        }
        assert_eq!(client.call("POST", "pair", &[], "nonsense").await.status, 403);
        assert_eq!(client.pair(&second).await.status, 403, "dropped after five");
        assert_eq!(service.devices().len(), 2);
    });
}

#[test]
fn every_other_route_needs_a_current_device() {
    let f = Fixture::new();
    f.series(1, "Show");
    f.episode(1, 1, &f.video("a.mkv", b"video"), Some(1.0));
    block_on(async {
        let mut client = f.paired().await;
        let id = client.get("library").await.json()[0]["id"].as_str().unwrap().to_string();
        let paths = ["hello", "browse", "library", "progress", &format!("episode/{id}/0"), &format!("op-ed/{id}"), "nothing"];
        let token = client.token.take().unwrap();
        for bad in [None, Some("1".repeat(64)), Some(String::new()), Some(hex(&sha256(token.as_bytes())))] {
            client.token = bad;
            for path in paths {
                assert_eq!(client.get(path).await.status, 401, "{path}");
            }
            // Nothing on the PC can change without a token.
            for (path, action) in [(format!("removal/{id}"), "trash"), (format!("op-ed/{id}"), "detect"), ("progress".into(), "sync")] {
                assert_eq!(client.call("POST", &path, &[("X-Anime-Action", action)], "").await.status, 401, "{path}");
            }
        }
        client.token = Some(token);
        assert_eq!(client.call("GET", "hello", &[("Origin", "https://example.com")], "").await.status, 403);
        assert_eq!(client.get("hello").await.status, 200);

        assert_eq!(f.host.started.load(Ordering::SeqCst), 0);

        // Removing the device works on a connection that is already open.
        let device = f.phone.service.devices()[0].id.clone();
        f.phone.service.remove_device(&device).unwrap();
        assert_eq!(client.get("hello").await.status, 401);
    });
}

#[test]
fn chunks_carry_their_hash_and_notice_changes() {
    let f = Fixture::new();
    let data: Vec<u8> = (0..MIB8 + 15).map(|i| (i % 251) as u8).collect();
    let path = f.video("a.mkv", &data);
    f.series(1, "Show");
    f.episode(1, 1, &path, Some(1.0));
    block_on(async {
        let mut client = f.paired().await;
        let id = client.get("library").await.json()[0]["id"].as_str().unwrap().to_string();
        let mut all = Vec::new();
        for offset in [0, MIB8] {
            let part = client.get(&format!("episode/{id}/{offset}")).await;
            assert_eq!(part.status, 200);
            assert_eq!(part.header("x-chunk-sha256").unwrap(), hex(&sha256(&part.body)));
            all.extend(part.body);
        }
        assert!(all == data);
        assert_eq!(client.get(&format!("episode/{id}/{}", data.len())).await.status, 409);
        assert_eq!(client.get(&format!("episode/{id}/-1")).await.status, 404);
        fs::write(&path, "replacement").unwrap();
        assert_eq!(client.get(&format!("episode/{id}/0")).await.status, 409);
    });
}

#[test]
fn series_carry_the_title_and_date_the_desktop_shows() {
    let f = Fixture::new();
    f.series(1, "Raw");
    f.series(2, "Unlinked");
    f.episode(1, 1, &f.video("a.mkv", b"video"), Some(1.0));
    f.episode(2, 2, &f.video("b.mkv", b"video"), Some(1.0));
    f.sql("UPDATE anime SET anilist_title=' English ', latest_episode_at='2026-05-02 00:25:07'", []);
    f.sql("UPDATE anime SET anilist_id=7, latest_episode_at=NULL WHERE id=1", []);
    let setting = "INSERT OR REPLACE INTO settings(key,value) VALUES('prefer_anilist_display_title',?1)";
    block_on(async {
        let mut client = f.paired().await;
        for (value, title) in [("0", None), ("1", Some("English"))] {
            f.sql(setting, [value]);
            let browse = client.get("browse").await.json();
            let find = |name: &str| browse["series"].as_array().unwrap().iter().find(|s| s["series"] == name).unwrap().clone();
            assert_eq!(find("Raw")["displayTitle"].as_str(), title);
            assert!(find("Raw").get("added").is_none());
            assert!(find("Unlinked").get("displayTitle").is_none());
            assert_eq!(find("Unlinked")["added"], 1_777_681_507_000i64);
        }
    });
}

#[test]
fn progress_and_categories_go_both_ways_and_the_newest_wins() {
    let f = Fixture::new();
    f.series(1, "Show");
    f.series(2, "Other");
    for (id, anime, number) in [(1, 1, 1.0), (2, 1, 2.0), (3, 2, 1.0)] {
        f.episode(id, anime, &f.video(&format!("{id}.mkv"), b"video"), Some(number));
    }
    f.sql("UPDATE episodes SET watched=1,position_seconds=1440,duration_seconds=1440 WHERE id=1", []);
    let row = |id: i64| -> (bool, f64, Option<String>) {
        super::catalog::read(&f.phone.database).unwrap()
            .query_row("SELECT watched,position_seconds,last_watched_at FROM episodes WHERE id=?", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
    };
    let category = || -> String {
        super::catalog::read(&f.phone.database).unwrap()
            .query_row("SELECT c.name FROM anime a JOIN categories c ON c.id=a.category_id WHERE a.id=1", [], |r| r.get(0))
            .unwrap()
    };
    block_on(async {
        let mut client = f.paired().await;
        let browse = client.get("browse").await.json();
        let ids: Vec<String> = (1..4).map(|n| {
            let file = browse["files"].as_array().unwrap().iter().find(|f| f["name"] == format!("{n}.mkv")).unwrap();
            file["episodeId"].as_str().unwrap().to_string()
        }).collect();
        let show = ids[0].split('#').next().unwrap().to_string();

        // Only what was ever played, under the ids that browse and drives use.
        let first = client.get("progress").await;
        let state = first.json();
        assert_eq!(show, format!("{}:1", state["library"].as_str().unwrap()));
        assert_eq!(state["episodes"].as_object().unwrap().len(), 1);
        assert_eq!(state["episodes"][&ids[0]]["watched"], true);
        assert_eq!(state["categories"], json!({}));
        let stamp = state["episodes"][&ids[0]]["updated"].as_i64().unwrap();
        let known = format!("progress/{}", &hex(&sha256(&first.body))[..16]);
        assert_eq!(client.get(&known).await.status, 204, "unchanged");

        let play = |updated: i64, position: f64, watched: bool| json!({"updated": updated, "position": position, "duration": 1440, "watched": watched});
        let sync = [("X-Anime-Action", "sync")];
        let body = json!({
            "episodes": {&ids[0]: play(stamp - 1, 300.0, false), &ids[1]: play(stamp + 1, 0.0, true), &ids[2]: play(stamp - 5000, 300.0, false),
                format!("{show}#99"): play(stamp, 0.0, true), "elsewhere:1#1": play(stamp, 0.0, true)},
            "categories": {&show: {"updated": stamp, "name": "From the phone"}, "elsewhere:1": {"updated": stamp, "name": "No"}},
        });
        assert_eq!(client.call("POST", "progress", &[], &body.to_string()).await.status, 403);
        let answer = client.call("POST", "progress", &sync, &body.to_string()).await.json();
        assert_eq!(answer["episodes"].as_object().unwrap().len(), 3, "unknown episodes are left out");
        assert_eq!(answer["episodes"][&ids[0]]["watched"], true, "older change loses");
        assert!(row(1).0 && row(2).0 && row(2).2.is_some());
        assert_eq!((row(3).0, row(3).1), (false, 300.0));
        assert_eq!(answer["episodes"][&ids[2]]["updated"], stamp - 5000);
        assert_eq!(category(), "From the phone");
        assert_eq!(answer["categories"], json!({&show: {"updated": stamp, "name": "From the phone"}}));
        assert_eq!(client.get(&known).await.status, 200);

        // Sending it again changes nothing. A change on the PC then wins.
        let before = client.get("progress").await.body;
        client.call("POST", "progress", &sync, &body.to_string()).await;
        assert_eq!(client.get("progress").await.body, before);
        f.sql("UPDATE anime SET category_id=1 WHERE id=1", []);
        client.call("POST", "progress", &sync, &body.to_string()).await;
        assert_ne!(category(), "From the phone");

        // A clock that runs ahead doesn't win forever.
        let body = json!({"episodes": {&ids[1]: play(stamp + 86_400_000, 700.0, false)}});
        let answer = client.call("POST", "progress", &sync, &body.to_string()).await.json();
        assert!(answer["episodes"][&ids[1]]["updated"].as_i64().unwrap() < stamp + 60_000);
        f.sql("UPDATE episodes SET position_seconds=800 WHERE id=2", []);
        assert_eq!(client.get("progress").await.json()["episodes"][&ids[1]]["position"], 800.0);

        for bad in [json!({"episodes": {&ids[1]: play(stamp, -1.0, false)}}), json!({"categories": {&show: {"updated": stamp, "name": " "}}}), json!([1])] {
            assert_eq!(client.call("POST", "progress", &sync, &bad.to_string()).await.status, 422);
        }
        // Long bodies are for paired devices only.
        let many: serde_json::Map<_, _> = (0..300).map(|n| (format!("{show}#{}", n + 1000), play(stamp, 90.0, false))).collect();
        let long = json!({"episodes": many}).to_string();
        assert!(long.len() > 4096);
        assert_eq!(client.call("POST", "progress", &sync, &long).await.status, 200);
        client.token = None;
        assert_eq!(client.call("POST", "progress", &sync, &long).await.status, 413);
    });
}

#[cfg(unix)]
#[test]
fn nothing_outside_a_library_folder_is_served() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    let outside = f.dir.join("private");
    fs::create_dir_all(&outside).unwrap();
    let secret = outside.join("secret.mkv");
    fs::write(&secret, "secret").unwrap();
    f.series(1, "Show");
    symlink(&secret, f.root.join("file.mkv")).unwrap();
    symlink(&outside, f.root.join("folder")).unwrap();
    let paths = [
        secret.clone(),
        f.root.join("file.mkv"),
        f.root.join("folder/secret.mkv"),
        f.root.join("../private/secret.mkv"),
        f.video("notes.txt", b"text"),
    ];
    let pipe = f.root.join("pipe.mkv");
    assert!(Command::new("mkfifo").arg(&pipe).status().unwrap().success());
    f.episode(9, 1, &pipe, None);
    let meta = fs::metadata(&secret).unwrap();
    for (i, path) in paths.iter().enumerate() {
        f.episode(i as i64 + 1, 1, path, None);
    }
    block_on(async {
        let mut client = f.paired().await;
        assert_eq!(client.get("library").await.json(), json!([]));
        for (i, path) in paths.iter().enumerate() {
            // Even with the id such a file would have.
            let id = crate::portable::source_id(i as i64 + 1, path.to_str().unwrap(), &meta);
            let reply = client.get(&format!("episode/{id}/0")).await;
            assert!([409, 503].contains(&reply.status) && reply.body.is_empty(), "{path:?}");
            assert_ne!(client.get(&format!("removal/{id}")).await.status, 200, "{path:?}");
        }
        assert_eq!(client.get(&format!("episode/9-{}/0", "0".repeat(64))).await.status, 409);
        for path in ["episode/../../etc/passwd/0", "poster/../anime-player.db", "library?x=1", "library/"] {
            assert_eq!(client.get(path).await.status, 404, "{path}");
        }
    });
    assert!(secret.exists());
}

#[test]
fn removal_trashes_exactly_what_was_confirmed() {
    let f = Fixture::new();
    f.series(1, "Show");
    let files = [f.video("a.mkv", b"one"), f.video("b.mkv", b"two"), f.video("c.mkv", b"three")];
    let note = f.video("a.ass", b"subtitles");
    for (i, path) in files.iter().enumerate() {
        f.episode(i as i64 + 1, 1, path, Some(i as f64));
    }
    block_on(async {
        let mut client = f.paired().await;
        let library = client.get("library").await.json();
        let path = format!("removal/{}", library[0]["id"].as_str().unwrap());
        let review = client.get(&path).await.json();
        assert_eq!((&review["title"], &review["count"]), (&json!("Show"), &json!(3)));
        let token = review["token"].as_str().unwrap().to_string();
        let trash = [("X-Anime-Action", "trash"), ("X-Confirm-Series", token.as_str())];

        assert_eq!(client.call("POST", &path, &trash[..1], "").await.status, 409, "not confirmed");
        assert_eq!(client.call("POST", &path, &trash[1..], "").await.status, 403, "no action");
        lock(&f.host.jobs).insert(1, true);
        assert_eq!(client.call("POST", &path, &trash, "").await.status, 423, "being analyzed");
        lock(&f.host.jobs).clear();
        fs::write(&files[2], "changed").unwrap();
        assert_eq!(client.call("POST", &path, &trash, "").await.status, 409, "another version");
        assert!(lock(&f.host.trashed).is_empty());

        // Stops at a file that can't go, and says so.
        *lock(&f.host.refuse) = Some(files[1].clone());
        let token = client.get(&path).await.json()["token"].as_str().unwrap().to_string();
        let trash = [("X-Anime-Action", "trash"), ("X-Confirm-Series", token.as_str())];
        assert_eq!(client.call("POST", &path, &trash, "").await.json(), json!({"moved": 1, "count": 3}));
        assert_eq!(client.get("library").await.json().as_array().unwrap().len(), 2);

        *lock(&f.host.refuse) = None;
        let library = client.get("library").await.json();
        let path = format!("removal/{}", library[0]["id"].as_str().unwrap());
        let token = client.get(&path).await.json()["token"].as_str().unwrap().to_string();
        let trash = [("X-Anime-Action", "trash"), ("X-Confirm-Series", token.as_str())];
        assert_eq!(client.call("POST", &path, &trash, "").await.json(), json!({"moved": 2, "count": 2}));
        assert_eq!(client.get("library").await.json(), json!([]));
    });
    assert_eq!(*lock(&f.host.trashed), files);
    assert!(note.exists());
    let conn = super::catalog::write(&f.phone.database).unwrap();
    let left: i64 = conn.query_row("SELECT COUNT(*) FROM anime", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 0);
}

#[test]
fn detection_uses_the_app_and_runs_one_title_at_a_time() {
    let f = Fixture::new();
    for (id, title) in [(1, "One"), (2, "Two"), (3, "Three")] {
        f.series(id, title);
        f.episode(id * 10, id, &f.video(&format!("{id}a.mkv"), b"x"), Some(1.0));
        if id < 3 {
            f.episode(id * 10 + 1, id, &f.video(&format!("{id}b.mkv"), b"y"), Some(2.0));
        }
    }
    block_on(async {
        let mut client = f.paired().await;
        let library = client.get("library").await.json();
        let path = |title: &str| {
            let list = library.as_array().unwrap();
            let entry = list.iter().find(|e| e["series"] == title).unwrap();
            format!("op-ed/{}", entry["id"].as_str().unwrap())
        };
        let detect = [("X-Anime-Action", "detect")];
        assert_eq!(client.call("POST", &path("One"), &[], "").await.status, 403);
        assert_eq!(client.call("POST", &path("Three"), &detect, "").await.status, 422);
        for _ in 0..2 {
            let status = client.call("POST", &path("One"), &detect, "").await.json();
            assert_eq!(status, json!({"state": "running", "message": "Fingerprinting 1/2"}));
        }
        assert_eq!(f.host.started.load(Ordering::SeqCst), 1);
        assert_eq!(client.call("POST", &path("Two"), &detect, "").await.status, 423);
        lock(&f.host.jobs).insert(1, false);
        assert_eq!(client.get(&path("One")).await.json()["state"], "done");
        assert_eq!(client.call("POST", &path("Two"), &detect, "").await.json()["state"], "running");
    });
}

#[test]
fn scores_go_through_the_pc_and_say_why_they_cannot() {
    let f = Fixture::new();
    f.series(1, "One");
    let video = f.video("1.mkv", b"x");
    f.episode(10, 1, &video, Some(1.0));
    block_on(async {
        let mut client = f.paired().await;
        let id = client.get("library").await.json()[0]["id"].as_str().unwrap().to_string();
        let path = format!("score/{id}");
        let save = [("X-Anime-Action", "score")];
        assert_eq!(client.get(&path).await.json(), json!({"state": "ready", "score": null}));
        assert_eq!(client.call("POST", &path, &[], r#"{"score":85}"#).await.status, 403);
        for body in ["", "{}", r#"{"score":null}"#, r#"{"score":101}"#, r#"{"score":-1}"#] {
            assert_eq!(client.call("POST", &path, &save, body).await.status, 422, "{body}");
        }
        assert_eq!(client.get(&path).await.json()["score"], json!(null));
        let saved = client.call("POST", &path, &save, r#"{"score":85}"#).await.json();
        assert_eq!(saved, json!({"state": "ready", "score": 85.0}));
        assert_eq!(client.get(&path).await.json(), saved);
        assert_eq!(client.call("POST", &path, &save, r#"{"score":0}"#).await.json()["score"], json!(null));

        for (answer, expected) in [
            (Ok(PhoneScore::SignedOut), json!({"state": "signedOut"})),
            (Ok(PhoneScore::Unlinked), json!({"state": "unlinked"})),
            (Err("Invalid token".to_string()), json!({"state": "signedOut"})),
            (Err("No luck".to_string()), json!({"state": "failed", "message": "No luck"})),
        ] {
            *lock(&f.host.score) = answer;
            assert_eq!(client.get(&path).await.json(), expected);
            assert_eq!(client.call("POST", &path, &save, r#"{"score":85}"#).await.json(), expected);
        }
        fs::write(&video, b"changed").unwrap();
        assert_eq!(client.get(&path).await.status, 409);
    });
}

#[test]
fn a_score_needs_a_link_and_a_login() {
    let f = Fixture::new();
    f.series(1, "One");
    let score = || block_on(crate::anilist::phone_score(&f._db, 1, Some(85.0))).unwrap();
    assert_eq!(score(), PhoneScore::Unlinked);
    f.sql("UPDATE anime SET anilist_id=5 WHERE id=1", []);
    assert_eq!(score(), PhoneScore::SignedOut);
}

#[test]
fn oversized_and_unclear_requests_end_the_connection() {
    let f = Fixture::new();
    block_on(async {
        let pin = f.start().await;
        let long = format!("GET /pc/hello HTTP/1.1\r\nX: {}\r\n\r\n", "a".repeat(17 * 1024));
        let body = "POST /pc/pair HTTP/1.1\r\nContent-Length: 4097\r\n\r\n";
        let chunked = "POST /pc/pair HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n";
        let twice = "POST /pc/pair HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n";
        for (request, status) in [(&*long, 431), (body, 413), (chunked, 400), (twice, 400), ("nonsense\r\n\r\n", 400)] {
            let mut client = pin.connect(f.port()).await;
            assert_eq!(client.send(request.as_bytes()).await.unwrap().status, status);
            assert!(client.send(b"GET /pc/hello HTTP/1.1\r\n\r\n").await.is_err(), "still open after {status}");
        }
        // Two requests in one write get two answers.
        let mut client = pin.connect(f.port()).await;
        let one = "GET /pc/hello HTTP/1.1\r\n\r\n";
        assert_eq!(client.send(one.repeat(2).as_bytes()).await.unwrap().status, 401);
        assert_eq!(client.send(b"").await.unwrap().status, 401);
    });
}

#[test]
fn starts_stops_and_keeps_its_port_and_certificate() {
    let f = Fixture::new();
    block_on(async {
        // Off by default, and nothing is created.
        f.phone.clone().resume().await;
        assert!(!f.phone.state().await.unwrap().on);
        assert!(!f.dir.join("data/phone").exists());
        assert!(f.phone.pairing().await.is_err());

        let taken = TcpListener::bind("0.0.0.0:0").await.unwrap();
        let port = taken.local_addr().unwrap().port();
        f.phone.save_setting(super::PORT_KEY, &port.to_string()).unwrap();
        let mut client = f.paired().await;
        let used = f.port();
        assert_ne!(used, port, "the taken port");
        let pin = f.pin().await;
        assert_eq!(client.get("hello").await.status, 200);
        assert!(f.phone.state().await.unwrap().on);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(f.dir.join("data/phone/identity.pem")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        f.phone.set_enabled(false).await.unwrap();
        let closed = timeout(Duration::from_secs(2), client.send(b"GET /pc/hello HTTP/1.1\r\n\r\n")).await;
        assert!(closed.unwrap().is_err(), "open connections end");
        assert!(TcpStream::connect(("127.0.0.1", used)).await.is_err());
        assert!(f.phone.state().await.unwrap().addresses.is_empty());

        // Back on after a restart of the app: same port, same certificate, same devices.
        f.phone.set_enabled(true).await.unwrap();
        f.phone.stop().await;
        let again = Phone::new(f.phone.database.clone(), "Test PC".into(), f.phone.site.clone(), f.host.clone()).unwrap();
        again.clone().resume().await;
        assert_eq!(f.port(), used);
        let mut second = pin.connect(used).await;
        second.token = client.token.clone();
        assert_eq!(second.get("hello").await.status, 200);
        let stream = TcpStream::connect(("127.0.0.1", used)).await.unwrap();
        assert!(Pin("0".repeat(64)).over(stream).await.is_err(), "another certificate");
        again.stop().await;
    });
}

/// Reads one request head from a plain socket.
async fn head(stream: &mut TcpStream) -> String {
    let mut data = Vec::new();
    while !data.ends_with(b"\r\n\r\n") {
        data.push(stream.read_u8().await.unwrap());
    }
    String::from_utf8(data).unwrap()
}

const UPGRADED: &[u8] = b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: kinokoi-link\r\n\r\n";

enum Seen {
    Control(TcpStream),
    Accept(String, TcpStream),
}

/// A relay with one invite and one host. Hands upgraded connections to the test.
async fn fake_relay() -> (String, mpsc::Receiver<Seen>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site = format!("http://{}", listener.local_addr().unwrap());
    let (send, seen) = mpsc::channel(8);
    tokio::spawn(async move {
        let auth = format!("Bearer {}.{}", "a".repeat(32), "b".repeat(64));
        while let Ok((mut stream, _)) = listener.accept().await {
            let head = head(&mut stream).await;
            let line = head.lines().next().unwrap().to_string();
            if line.starts_with("POST /link/v1/hosts ") {
                let mut body = [0; 17];
                stream.read_exact(&mut body).await.unwrap();
                let (status, reply) = if &body == br#"{"invite":"good"}"# {
                    (200, json!({"hostId": "a".repeat(32), "hostKey": "b".repeat(64)}).to_string())
                } else {
                    (403, String::new())
                };
                let text = format!("HTTP/1.1 {status} X\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}", reply.len());
                stream.write_all(text.as_bytes()).await.unwrap();
                continue;
            }
            let lower = head.to_ascii_lowercase();
            assert!(lower.contains("upgrade: kinokoi-link") && lower.contains("connection: upgrade"));
            assert!(head.contains(&auth));
            stream.write_all(UPGRADED).await.unwrap();
            let path = line.split(' ').nth(1).unwrap();
            let next = match path.strip_prefix("/link/v1/accept/") {
                Some(id) => Seen::Accept(id.into(), stream),
                None => {
                    assert_eq!(path, "/link/v1/control");
                    Seen::Control(stream)
                }
            };
            if send.send(next).await.is_err() {
                break;
            }
        }
    });
    (site, seen)
}

async fn next(seen: &mut mpsc::Receiver<Seen>) -> Seen {
    timeout(Duration::from_secs(5), seen.recv()).await.expect("no connection").unwrap()
}

#[test]
fn relay_streams_reach_the_same_service() {
    block_on(async {
        let (site, mut seen) = fake_relay().await;
        let f = Fixture::with_site(&site);
        assert!(f.phone.join_relay("good").await.is_err(), "phone access is off");
        let pin = f.start().await;
        assert!(f.phone.join_relay("used").await.unwrap_err().contains("invite"));
        f.phone.join_relay(&format!("{site}/invite#good")).await.unwrap();
        let Seen::Control(mut control) = next(&mut seen).await else { panic!("expected control") };
        sleep(Duration::from_millis(50)).await;
        assert_eq!(f.phone.state().await.unwrap().relay, Status::Connected);

        control.write_all(b"{\"type\":\"later\",\"x\":1}\nnonsense\n{\"type\":\"pi").await.unwrap();
        control.write_all(b"ng\"}\n").await.unwrap();
        let mut pong = [0; 16];
        control.read_exact(&mut pong).await.unwrap();
        assert_eq!(&pong, b"{\"type\":\"pong\"}\n");

        // Pair and browse through the relay.
        let link = f.phone.pairing().await.unwrap().link;
        let payload = link.strip_prefix(&format!("{site}/pair#")).unwrap();
        let payload = base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, payload).unwrap();
        let payload: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(payload["relay"], json!({"url": site, "host": "a".repeat(32)}));
        assert_eq!((&payload["v"], &payload["cert"]), (&json!(1), &json!(pin.0)));
        let id = "c".repeat(32);
        control.write_all(format!("{{\"type\":\"open\",\"stream\":\"{id}\"}}\n").as_bytes()).await.unwrap();
        let Seen::Accept(stream, socket) = next(&mut seen).await else { panic!("expected accept") };
        assert_eq!(stream, id);
        let mut client = pin.over(socket).await.unwrap();
        let reply = client.pair(payload["code"].as_str().unwrap()).await;
        client.token = Some(reply.json()["token"].as_str().unwrap().into());
        assert_eq!(client.get("browse").await.status, 200);
        assert_eq!(client.get("hello").await.json()["relay"], payload["relay"]);

        // Bad stream ids are ignored. A lost control connection comes back, streams stay.
        control.write_all(b"{\"type\":\"open\",\"stream\":\"../control\"}\n").await.unwrap();
        drop(control);
        let Seen::Control(mut control) = next(&mut seen).await else { panic!("expected control") };
        assert_eq!(client.get("hello").await.status, 200);

        f.phone.set_enabled(false).await.unwrap();
        assert_eq!(control.read(&mut pong).await.unwrap_or(0), 0, "control ends");
        assert!(client.send(b"GET /pc/hello HTTP/1.1\r\n\r\n").await.is_err(), "streams end");

        // The account survives, until it is disconnected.
        f.phone.set_enabled(true).await.unwrap();
        assert!(matches!(next(&mut seen).await, Seen::Control(_)));
        f.phone.leave_relay().await.unwrap();
        assert_eq!(f.phone.state().await.unwrap().relay, Status::Off);
        assert!(!f.dir.join("data/phone/relay.json").exists());
        assert!(f.phone.service.relay().is_null());
        let link = f.phone.pairing().await.unwrap().link;
        assert!(link.len() < 700);
    });
}

#[test]
fn only_https_servers_are_used() {
    assert!(super::is_safe_site(super::SITE));
    assert!(super::is_safe_site("http://127.0.0.1:47640"));
    for site in ["http://example.com", "http://localhost.example.com", "ftp://127.0.0.1", "x"] {
        assert!(!super::is_safe_site(site), "{site}");
    }
}

fn node_works() -> bool {
    Command::new("node").arg("--version").output().is_ok_and(|out| out.status.success())
}

/// Runs a script from the repository root and returns what it printed.
fn node(script: &str, args: &[&str]) -> Vec<u8> {
    let out = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .args(["--input-type=module", "-e", script, "--"])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    out.stdout
}

/// The same requests to android/pc-library.mjs and to this service, on the same files.
#[cfg(target_os = "linux")]
#[test]
fn answers_match_the_node_service() {
    use std::time::UNIX_EPOCH;
    if !node_works() {
        eprintln!("skipped: node is not installed");
        return;
    }
    let f = Fixture::new();
    let names = [
        ("Zeta/plain - 01.mkv", 1, Some(1.0)),
        ("Zeta/half - 1.5.mkv", 1, Some(1.5)),
        ("Zeta/\"quoted\" \\ tab\t\u{1}\u{7f} é 日本語 😀\u{2028}.MP4", 1, Some(2.0)),
        ("alpha/OVA a.mkv", 2, Some(3.0)),
        ("alpha/OVA b.v2.mkv", 2, Some(3.0)),
        ("alpha/no number.m2ts", 2, None),
    ];
    f.series(1, "Zeta \"Z\" </é>");
    f.series(2, "alpha");
    f.series(3, "Empty");
    f.sql("UPDATE anime SET anilist_id=77, tracker_offset=48, anilist_cover_path='anilist-covers/77.png' WHERE id=1", []);
    fs::create_dir_all(f.dir.join("data/anilist-covers")).unwrap();
    fs::write(f.dir.join("data/anilist-covers/77.png"), b"\x89PNG\r\n\x1a\nimage").unwrap();
    // Times whose fractions of a millisecond are easy to round differently.
    let times = [1_700_000_000_123_456_789, 1, 999_999_999, 1_234_567_890_000_000_000, 1_766_000_000_000_000_001, 1_699_999_999_999_999_999u64];
    for (i, (name, anime, number)) in names.iter().enumerate() {
        let path = f.video(name, format!("video {i}").as_bytes());
        let time = UNIX_EPOCH + Duration::from_nanos(times[i]);
        fs::File::options().write(true).open(&path).unwrap().set_modified(time).unwrap();
        f.episode(i as i64 + 1, *anime, &path, *number);
    }
    f.sql("UPDATE episodes SET duration_seconds=1440.125, position_seconds=82.5, last_watched_at='2026-05-02 00:25:07' WHERE id=1", []);
    f.sql("UPDATE episodes SET duration_seconds=1440, watched=1, last_watched_at='2026-05-02 00:25:07' WHERE id=2", []);
    f.sql("UPDATE episodes SET position_seconds=59 WHERE id=3", []);
    f.sql("INSERT INTO episode_op_ed_segments(episode_id,kind,status,start_sec,end_sec) VALUES(1,'op','matched',10,99.5),(1,'ed','pending',1,2)", []);

    block_on(async {
        let mut client = f.paired().await;
        let library = client.get("library").await.json();
        let ids: Vec<&str> = library.as_array().unwrap().iter().map(|e| e["id"].as_str().unwrap()).collect();
        assert_eq!(ids.len(), names.len());
        let poster = client.get("browse").await.json()["series"].as_array().unwrap().iter()
            .find_map(|s| s["poster"].as_str().map(str::to_string)).unwrap();
        let mut requests = vec![
            ("GET", "browse".to_string(), ""),
            ("GET", "library".into(), ""),
            ("GET", format!("poster/{poster}"), ""),
            ("GET", format!("poster/{}", "0".repeat(64)), ""),
            ("GET", format!("removal/{}", ids[0]), ""),
            ("POST", format!("removal/{}", ids[0]), ""),
            ("POST", format!("removal/{}", ids[0]), "trash"),
            ("GET", format!("op-ed/{}", ids[0]), ""),
            ("POST", format!("op-ed/{}", ids[0]), "trash"),
            ("GET", format!("op-ed/1-{}", "0".repeat(64)), ""),
            ("GET", format!("removal/999-{}", "0".repeat(64)), ""),
            ("GET", format!("episode/01-{}/0", "0".repeat(64)), ""),
            ("GET", format!("episode/{}/x", ids[0]), ""),
            ("GET", format!("episode/{}/99999999999999999", ids[0]), ""),
            ("GET", format!("episode/{}/9999999999999999", ids[0]), ""),
            ("GET", "library?x".into(), ""),
            ("POST", "library".into(), ""),
            ("PUT", "nothing".into(), ""),
            ("GET", "nothing".into(), ""),
        ];
        for id in &ids {
            requests.extend([0, 3, 7, 100].map(|at| ("GET", format!("episode/{id}/{at}"), "")));
        }
        let script = r#"
import { createServer } from 'node:http'
import { libraryHandler } from './android/pc-library.mjs'
const [database, list] = process.argv.slice(1)
const local = ['127.0.0.1']
const server = createServer(libraryHandler(database, local, async () => {}, local, () => { throw Error('trash') }))
await new Promise(done => server.listen(0, '127.0.0.1', done))
const result = []
for (const [method, path, action] of JSON.parse(list)) {
  const headers = action ? {'X-Anime-Action': action} : {}
  const r = await fetch(`http://127.0.0.1:${server.address().port}/pc/${path}`, {method, headers})
  const h = name => r.headers.get(name)
  const json = h('content-type') === 'application/json'
  result.push([r.status, h('content-type'), h('x-chunk-sha256'), h('cache-control'), await (json ? r.json() : r.text())])
}
console.log(JSON.stringify(result))
process.exit()
"#;
        let list = serde_json::to_string(&requests).unwrap();
        let expected = node(script, &[f.phone.database.to_str().unwrap(), &list]);
        let expected: Vec<Value> = serde_json::from_slice(&expected).unwrap();
        assert_eq!(expected.len(), requests.len());
        for ((method, path, action), expected) in requests.iter().zip(expected) {
            let headers = [("X-Anime-Action", *action)];
            let reply = client.call(method, path, &headers[..usize::from(!action.is_empty())], "").await;
            let is_json = reply.header("content-type").as_deref() == Some("application/json");
            let body = if is_json { reply.json() } else { String::from_utf8_lossy(&reply.body).into() };
            let ours = json!([
                reply.status,
                reply.header("content-type"),
                reply.header("x-chunk-sha256"),
                reply.header("cache-control"),
                body,
            ]);
            assert_eq!(ours, expected, "{method} {path}");
        }
    });
}

/// HTTP/2 can't carry the Upgrade requests, and the public server would choose it if offered.
#[test]
fn the_relay_is_only_offered_http_1() {
    block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("https://{}/link/v1/host", listener.local_addr().unwrap());
        let request = tokio::spawn(super::relay::client().unwrap().get(url).send());
        let (stream, _) = listener.accept().await.unwrap();
        let hello = tokio_rustls::LazyConfigAcceptor::new(Default::default(), stream);
        let hello = timeout(Duration::from_secs(5), hello).await.unwrap().unwrap();
        let offered: Vec<Vec<u8>> = hello.client_hello().alpn().unwrap().map(<[u8]>::to_vec).collect();
        assert_eq!(offered, [b"http/1.1".to_vec()]);
        request.abort();
    });
}

/// Against the real relay: `server/` in this repository, or KINOKOI_TEST_SERVER.
#[test]
fn works_with_the_real_relay() {
    let folder = std::env::var_os("KINOKOI_TEST_SERVER").map_or_else(
        || Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("server"),
        PathBuf::from,
    );
    if !folder.join("server.mjs").exists() || !node_works() {
        eprintln!("skipped: no relay in {}", folder.display());
        return;
    }
    struct Kill(std::process::Child, PathBuf);
    impl Drop for Kill {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
            let _ = fs::remove_dir_all(&self.1);
        }
    }
    let state = std::env::temp_dir().join(format!("kinokoi-relay-{}", super::files::random_hex(8).unwrap()));
    fs::create_dir_all(&state).unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let mut server = Command::new("node");
    server.arg(folder.join("server.mjs")).env("KINOKOI_STATE", &state).env("PORT", port.to_string());
    let _server = Kill(server.env("HOST", "127.0.0.1").stdout(std::process::Stdio::null()).spawn().unwrap(), state.clone());
    let invite = || {
        let mut cli = Command::new("node");
        let out = cli.arg(folder.join("cli.mjs")).args(["invite", "PC"]).env("KINOKOI_STATE", &state).output().unwrap();
        String::from_utf8(out.stdout).unwrap()
    };
    let data: Vec<u8> = (0..MIB8 + 15).map(|i| (i % 251) as u8).collect();
    let f = Fixture::with_site(&format!("http://127.0.0.1:{port}"));
    f.series(1, "Show");
    f.episode(1, 1, &f.video("a.mkv", &data), Some(1.0));
    block_on(async {
        for _ in 0..100 {
            if TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
        let pin = f.start().await;
        let code = invite();
        f.phone.join_relay(&code).await.unwrap();
        for _ in 0..100 {
            if f.phone.state().await.unwrap().relay == Status::Connected {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(f.phone.state().await.unwrap().relay, Status::Connected);
        let host = f.phone.account().unwrap().host;
        let connect = async |host: &str| {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let request = format!("GET /link/v1/connect/{host} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: kinokoi-link\r\n\r\n");
            stream.write_all(request.as_bytes()).await.unwrap();
            let reply = timeout(Duration::from_secs(5), head(&mut stream)).await.unwrap();
            (reply[9..12].to_string(), stream)
        };
        let (_, token) = f.phone.service.add_device("Phone".into()).unwrap();
        let mut clients = Vec::new();
        for _ in 0..4 {
            let (status, stream) = connect(&host).await;
            assert_eq!(status, "101");
            let mut client = pin.over(stream).await.unwrap();
            client.token = Some(token.clone());
            clients.push(client);
        }
        let id = clients[0].get("library").await.json()[0]["id"].as_str().unwrap().to_string();
        for client in &mut clients {
            let mut all = client.get(&format!("episode/{id}/0")).await.body;
            all.extend(client.get(&format!("episode/{id}/{MIB8}")).await.body);
            assert!(all == data);
        }
        f.phone.leave_relay().await.unwrap();
        sleep(Duration::from_millis(100)).await;
        assert_eq!(connect(&host).await.0, "404", "offline");
        assert!(f.phone.join_relay(&code).await.unwrap_err().contains("invite"), "used invite");
    });
}

/// Times of a segment's packets, in seconds.
fn packets(tool: &std::path::Path, file: &std::path::Path, stream: &str) -> Vec<f64> {
    let probe = tool.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let out = crate::media_tools::hidden_command(&probe)
        .args(["-v", "error", "-select_streams", stream, "-show_entries", "packet=pts_time", "-of", "csv=p=0"])
        .arg(file)
        .output()
        .unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    text.lines().filter_map(|l| l.trim_end_matches(',').parse().ok()).collect()
}

#[test]
fn stream_segments_join_without_a_gap() {
    use crate::media_tools::{ffmpeg_path, hidden_command};
    let Ok(tool) = ffmpeg_path() else { return };
    let f = Fixture::new();
    // The sound starts late and has another sample rate.
    let path = f.video("tone.mkv", b"");
    assert!(hidden_command(&tool)
        .args(["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24000/1001"])
        .args(["-itsoffset", "0.3", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100"])
        .args(["-t", "20", "-c:v", "mpeg4", "-c:a", "flac", "-y"])
        .arg(&path)
        .status()
        .unwrap()
        .success());
    f.series(1, "Show");
    f.episode(1, 1, &path, Some(1.0));
    block_on(async {
        let mut client = f.paired().await;
        let id = client.get("library").await.json()[0]["id"].as_str().unwrap().to_string();
        let (mut sound, mut video) = (vec![], vec![]);
        for index in 0..3 {
            let reply = client.get(&format!("stream/{id}/480/{index}")).await;
            assert_eq!(reply.status, 200);
            let part = path.with_file_name(format!("{index}.ts"));
            fs::write(&part, &reply.body).unwrap();
            let times = packets(&tool, &part, "a");
            assert!((times[0] - f64::from(index * 8 + 1)).abs() < 0.001, "{}", times[0]);
            sound.extend(times);
            video.extend(packets(&tool, &part, "v"));
        }
        assert!(sound.len() > 900);
        for pair in sound.windows(2) {
            assert!((pair[1] - pair[0] - 1024.0 / 48000.0).abs() < 0.0001, "{pair:?}");
        }
        assert_eq!(video.len(), 480);
        for pair in video.windows(2) {
            assert!((pair[1] - pair[0] - 1001.0 / 24000.0).abs() < 0.002, "{pair:?}");
        }
    });
}

#[test]
fn paired_streams_are_seekable_and_version_bound() {
    use crate::media_tools::{ffmpeg_path, hidden_command};
    let Ok(tool) = ffmpeg_path() else { return };
    let f = Fixture::new();
    let path = f.video("silent.mkv", b"");
    assert!(hidden_command(&tool)
        .args([
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=960x540:rate=12",
            "-t",
            "10",
            "-c:v",
            "mpeg4",
            "-y"
        ])
        .arg(&path)
        .status()
        .unwrap()
        .success());
    f.series(1, "Show");
    f.episode(1, 1, &path, Some(1.0));
    block_on(async {
        let mut client = f.paired().await;
        let id = client.get("library").await.json()[0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let base = format!("stream/{id}");
        assert_eq!(
            client.get(&format!("{base}/duration")).await.json()["seconds"],
            10.0
        );
        for part in ["480/1", "480/0", "720/0"] {
            let reply = client.get(&format!("{base}/{part}")).await;
            assert_eq!(reply.status, 200);
            assert_eq!(reply.body[0], 0x47);
            assert_eq!(
                reply.header("x-chunk-sha256").unwrap(),
                hex(&sha256(&reply.body))
            );
        }
        assert_eq!(client.get(&format!("{base}/1080/0")).await.status, 404);
        fs::write(path, "changed").unwrap();
        assert_eq!(client.get(&format!("{base}/480/0")).await.status, 409);
    });
}
