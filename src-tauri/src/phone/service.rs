//! Pairing, device tokens and routes. The same over the LAN port and relay streams.
//! Contract: docs/phone-link.md.

use std::collections::HashSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::json;
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::{OnceCell, Semaphore};
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;

use super::catalog::{self, Images};
use super::files::{hex, random_hex, sha256};
use super::http::{self, ReadError, Request, Response};
use super::sync;
use crate::anilist::PhoneScore;

const HANDSHAKE_TIME: Duration = Duration::from_secs(10);
const FIRST_REQUEST: Duration = Duration::from_secs(10);
const IDLE: Duration = Duration::from_secs(60);
const CODE_LIFE: Duration = Duration::from_secs(10 * 60);
const MAX_CODES: usize = 8;
const MAX_FAILURES: u32 = 5;
const MAX_NAME: usize = 60;
/// Requests that read files or the database at once. More wait their turn.
const WORKERS: usize = 8;
const SYNC: &str = "/pc/progress";
const LAST_SEEN_STEP: i64 = 60;
/// Phones wait a little longer than this.
const ANILIST_TIME: Duration = Duration::from_secs(20);

pub enum Detection {
    Running(String),
    Done,
    Failed,
}

pub type ScoreAnswer<'a> = Pin<Box<dyn Future<Output = Result<PhoneScore, String>> + Send + 'a>>;

/// What the service needs from the rest of the app.
pub trait Host: Send + Sync + 'static {
    /// Queues the app's own OP/ED detection for a title.
    fn detect(&self, anime: i64, title: &str) -> Result<(), String>;
    /// Detection work for a title, or how the last of it ended. `None` without any.
    fn detection(&self, anime: i64) -> Option<Detection>;
    /// The title's AniList score, after saving `change` if there is one.
    fn score(&self, anime: i64, change: Option<f64>) -> ScoreAnswer<'_>;
    /// Moves to the trash, never deletes for good.
    fn trash(&self, path: &Path) -> Result<(), String>;
    fn library_changed(&self);
    /// Something the Device access screen shows has changed.
    fn phones_changed(&self);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub last_seen_at: Option<i64>,
    #[serde(skip)]
    digest: String,
}

#[derive(Default)]
struct Codes {
    open: Vec<([u8; 32], Instant)>,
    failures: u32,
}

/// Lets requests that arrive together share one answer.
#[derive(Default)]
struct Shared(Mutex<Weak<OnceCell<Option<Arc<Vec<u8>>>>>>);

impl Shared {
    async fn get(&self, make: impl Future<Output = Option<Arc<Vec<u8>>>>) -> Option<Arc<Vec<u8>>> {
        let cell = {
            let mut current = lock(&self.0);
            current.upgrade().unwrap_or_else(|| {
                let cell = Arc::new(OnceCell::new());
                *current = Arc::downgrade(&cell);
                cell
            })
        };
        cell.get_or_init(|| make).await.clone()
    }
}

pub struct Service {
    database: PathBuf,
    pub name: String,
    pub host: Arc<dyn Host>,
    port: Mutex<u16>,
    /// The relay's address and this PC's id on it. Paired phones learn it from `hello`.
    relay: Mutex<Option<(String, String)>>,
    devices: Mutex<Vec<Device>>,
    codes: Mutex<Codes>,
    images: Mutex<Images>,
    library: Shared,
    browse: Shared,
    /// Titles whose detection a phone started.
    detecting: Mutex<HashSet<i64>>,
    removing: Mutex<()>,
    workers: Arc<Semaphore>,
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs() as i64)
}

fn same(a: &[u8], b: &[u8]) -> bool {
    a.ct_eq(b).into()
}

impl Service {
    pub fn new(database: PathBuf, name: String, host: Arc<dyn Host>) -> catalog::Result<Arc<Self>> {
        let devices = catalog::write(&database)?
            .prepare("SELECT id,name,last_seen_at,token_sha256 FROM phone_devices ORDER BY created_at,rowid")?
            .query_map([], |row| {
                Ok(Device {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    last_seen_at: row.get(2)?,
                    digest: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Arc::new(Self {
            database,
            name,
            host,
            port: Mutex::default(),
            relay: Mutex::default(),
            devices: Mutex::new(devices),
            codes: Mutex::default(),
            images: Mutex::default(),
            library: Shared::default(),
            browse: Shared::default(),
            detecting: Mutex::default(),
            removing: Mutex::default(),
            workers: Arc::new(Semaphore::new(WORKERS)),
        }))
    }

    pub fn set_port(&self, port: u16) {
        *lock(&self.port) = port;
    }

    pub fn set_relay(&self, relay: Option<(String, String)>) {
        *lock(&self.relay) = relay;
    }

    /// How phones reach this PC through the relay. Null without one.
    pub fn relay(&self) -> serde_json::Value {
        lock(&self.relay).as_ref().map_or(json!(null), |(url, host)| json!({"url": url, "host": host}))
    }

    /// This PC's addresses on its networks, most useful first.
    pub fn addresses(&self) -> Vec<String> {
        let port = *lock(&self.port);
        if port == 0 {
            return Vec::new();
        }
        let mut found: Vec<_> = if_addrs::get_if_addrs()
            .unwrap_or_default()
            .into_iter()
            .filter(|i| !["docker", "veth", "virbr", "br-"].iter().any(|name| i.name.starts_with(name)))
            .filter_map(|i| match i.ip() {
                std::net::IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_link_local() => Some(ip),
                _ => None,
            })
            .collect();
        found.sort_by_key(|ip| (!ip.is_private(), ip.octets()[0] != 192));
        found.dedup();
        found.truncate(6);
        found.into_iter().map(|ip| format!("{ip}:{port}")).collect()
    }

    pub fn devices(&self) -> Vec<Device> {
        lock(&self.devices).clone()
    }

    pub fn remove_device(&self, id: &str) -> catalog::Result<()> {
        // Out of the list first, so it is locked out even if the database is busy.
        lock(&self.devices).retain(|device| device.id != id);
        catalog::write(&self.database)?.execute("DELETE FROM phone_devices WHERE id=?1", [id])?;
        Ok(())
    }

    pub fn new_code(&self) -> std::io::Result<String> {
        let code = random_hex(16)?;
        let mut codes = lock(&self.codes);
        codes.open.retain(|(_, until)| *until > Instant::now());
        if codes.open.len() >= MAX_CODES {
            codes.open.remove(0);
        }
        codes.open.push((sha256(code.as_bytes()), Instant::now() + CODE_LIFE));
        codes.failures = 0;
        Ok(code)
    }

    pub fn drop_codes(&self) {
        *lock(&self.codes) = Codes::default();
    }

    fn use_code(&self, code: &str) -> bool {
        let digest = sha256(code.as_bytes());
        let mut codes = lock(&self.codes);
        codes.open.retain(|(_, until)| *until > Instant::now());
        let mut found = None;
        for (index, (open, _)) in codes.open.iter().enumerate() {
            if same(open, &digest) {
                found = Some(index);
            }
        }
        if let Some(index) = found {
            codes.open.remove(index);
            codes.failures = 0;
            return true;
        }
        codes.failures += 1;
        if codes.failures >= MAX_FAILURES {
            *codes = Codes::default();
        }
        false
    }

    #[cfg(test)]
    pub fn expire_codes(&self) {
        for (_, until) in &mut lock(&self.codes).open {
            *until = Instant::now();
        }
    }

    /// Serves one connection until either side ends it.
    pub async fn serve(self: Arc<Self>, tls: TlsAcceptor, stream: impl AsyncRead + AsyncWrite + Unpin) {
        let Ok(Ok(mut stream)) = timeout(HANDSHAKE_TIME, tls.accept(stream)).await else { return };
        let mut buffer = Vec::new();
        let mut idle = FIRST_REQUEST;
        loop {
            let (response, keep) = match http::read(&mut stream, &mut buffer, idle, |request| self.body_limit(request)).await {
                Ok(request) => (self.answer(&request).await, request.keep_alive),
                Err(ReadError::Refused(status)) => (Response::empty(status), false),
                Err(ReadError::Closed) => break,
            };
            if response.write(&mut stream, keep).await.is_err() || !keep {
                break;
            }
            idle = IDLE;
        }
        let _ = timeout(Duration::from_secs(2), stream.shutdown()).await;
    }

    /// Only a paired device may send more than a few bytes.
    fn body_limit(self: &Arc<Self>, request: &Request) -> usize {
        if request.path == SYNC && self.is_paired(request) { sync::MAX_BODY } else { http::MAX_BODY }
    }

    async fn answer(self: &Arc<Self>, request: &Request) -> Response {
        if request.header("origin").is_some() {
            return Response::empty(403);
        }
        if request.path == "/pc/pair" {
            return if request.method == "POST" { self.pair(&request.body).await } else { Response::empty(403) };
        }
        if !self.is_paired(request) {
            return Response::empty(401);
        }
        self.route(request).await.unwrap_or_else(|| Response::empty(503))
    }

    /// Runs file and database work off the async threads. `None` after an error.
    async fn work<T: Send + 'static>(
        self: &Arc<Self>,
        run: impl FnOnce(&Self) -> catalog::Result<T> + Send + 'static,
    ) -> Option<T> {
        let turn = self.workers.clone().acquire_owned().await.ok()?;
        let service = self.clone();
        let task = tokio::task::spawn_blocking(move || {
            // Held until the work ends, even if the phone hangs up first.
            let _turn = turn;
            run(&service)
        });
        match task.await {
            Ok(Ok(value)) => Some(value),
            Ok(Err(error)) => {
                crate::crash_log::log("WARN", &format!("phone request failed: {error}"));
                None
            }
            Err(_) => None,
        }
    }

    async fn pair(self: &Arc<Self>, body: &[u8]) -> Response {
        #[derive(Deserialize)]
        struct Pair {
            code: String,
            name: String,
        }
        let pair = serde_json::from_slice::<Pair>(body).ok();
        // A request that can't be read counts as a wrong code.
        if !self.use_code(pair.as_ref().map_or("", |pair| &pair.code)) {
            return Response::empty(403);
        }
        let name: String = pair
            .iter()
            .flat_map(|pair| pair.name.chars())
            .filter(|c| !c.is_control())
            .take(MAX_NAME)
            .collect();
        let name = if name.trim().is_empty() { "Device".to_string() } else { name.trim().to_string() };
        let paired = self.work(move |service| service.add_device(name)).await;
        let Some((device, token)) = paired else { return Response::empty(503) };
        self.host.phones_changed();
        Response::json(&json!({"device": device, "token": token, "name": self.name}))
    }

    pub fn add_device(&self, name: String) -> catalog::Result<(String, String)> {
        let (id, token) = (random_hex(16)?, random_hex(32)?);
        let digest = hex(&sha256(token.as_bytes()));
        let seen = now();
        catalog::write(&self.database)?.execute(
            "INSERT INTO phone_devices(id,name,token_sha256,created_at,last_seen_at) VALUES(?1,?2,?3,?4,?4)",
            params![id, name, digest, seen],
        )?;
        let device = Device { id: id.clone(), name, last_seen_at: Some(seen), digest };
        lock(&self.devices).push(device);
        Ok((id, token))
    }

    /// Whether the request has a paired device's token.
    fn is_paired(self: &Arc<Self>, request: &Request) -> bool {
        let header = request.header("authorization");
        let Some(token) = header.and_then(|header| header.strip_prefix("Bearer ")) else { return false };
        let digest = hex(&sha256(token.as_bytes()));
        let seen = now();
        let mut devices = lock(&self.devices);
        let mut found = None;
        for device in devices.iter_mut() {
            if same(device.digest.as_bytes(), digest.as_bytes()) {
                found = Some(device);
            }
        }
        let Some(device) = found else { return false };
        if seen - device.last_seen_at.unwrap_or(0) >= LAST_SEEN_STEP {
            device.last_seen_at = Some(seen);
            let (service, id) = (self.clone(), device.id.clone());
            tokio::task::spawn_blocking(move || {
                if let Ok(conn) = catalog::write(&service.database) {
                    let _ = conn.execute("UPDATE phone_devices SET last_seen_at=?2 WHERE id=?1", params![id, seen]);
                }
                service.host.phones_changed();
            });
        }
        true
    }

    /// `None` is an error on this side, 503.
    async fn route(self: &Arc<Self>, request: &Request) -> Option<Response> {
        let get = request.method == "GET";
        let post = |action| request.method == "POST" && request.header("x-anime-action") == Some(action);
        let path = &*request.path;
        if let Some(id) = path.strip_prefix("/pc/removal/").filter(|id| catalog::is_id(id)) {
            if !(get || post("trash")) {
                return Some(Response::empty(403));
            }
            let (id, confirm) = (id.to_string(), request.header("x-confirm-series").unwrap_or("").to_string());
            return self.work(move |service| service.removal(&id, (!get).then_some(&*confirm))).await;
        }
        if let Some(id) = path.strip_prefix("/pc/op-ed/").filter(|id| catalog::is_id(id)) {
            if get || post("detect") {
                let id = id.to_string();
                return self.work(move |service| service.op_ed(&id, !get)).await;
            }
        }
        if let Some(id) = path.strip_prefix("/pc/score/").filter(|id| catalog::is_id(id)) {
            if !(get || post("score")) {
                return Some(Response::empty(403));
            }
            return self.score(id.to_string(), (!get).then_some(&*request.body)).await;
        }
        if path == SYNC && post("sync") {
            let body = request.body.clone();
            return self.work(move |service| {
                let Some((answer, changed)) = sync::apply(&service.database, &body)? else { return Ok(Response::empty(422)) };
                if changed {
                    service.host.library_changed();
                }
                Ok(Response::json(&answer))
            }).await;
        }
        if !get {
            return Some(Response::empty(403));
        }
        if let Some(known) = path.strip_prefix(SYNC).filter(|rest| rest.is_empty() || rest.starts_with('/')) {
            let known = known.trim_start_matches('/').to_string();
            return self.work(move |service| {
                let (body, revision) = sync::state(&service.database)?;
                let same = revision == known;
                Ok(if same { Response::empty(204) } else { Response::ok("application/json", body) })
            }).await;
        }
        if let Some(id) = path.strip_prefix("/pc/poster/") {
            let Some(file) = lock(&self.images).get(id).cloned() else { return Some(Response::empty(404)) };
            let id = id.to_string();
            let image = self.work(move |_| catalog::read_poster(&file, &id)).await?;
            return Some(image.map_or_else(|| Response::empty(404), |(kind, bytes)| Response::ok(kind, bytes)));
        }
        if let Some(rest) = path.strip_prefix("/pc/stream/") {
            let Some((id, part)) = super::transcode::parse(rest) else { return Some(Response::empty(404)) };
            return self.work(move |service| super::transcode::serve(&service.database, &id, part)).await;
        }
        if let Some((id, offset)) = path.strip_prefix("/pc/episode/").and_then(|rest| rest.split_once('/')) {
            let digits = (1..=16).contains(&offset.len()) && offset.bytes().all(|b| b.is_ascii_digit());
            if !catalog::is_id(id) || !digits {
                return Some(Response::empty(404));
            }
            let (id, offset) = (id.to_string(), offset.parse().ok()?);
            let part = self.work(move |service| catalog::chunk(&service.database, &id, offset)).await?;
            return Some(part.map_or_else(
                || Response::empty(409),
                |(bytes, sha)| Response::ok("application/octet-stream", bytes).with_sha(sha),
            ));
        }
        let data = match path {
            "/pc/hello" => {
                let addresses = self.work(|service| Ok(service.addresses())).await?;
                let relay = self.relay();
                // Every paired device may manage the library. Apps before 0.7.3 look for this.
                return Some(Response::json(
                    &json!({"name": self.name, "addresses": addresses, "relay": relay, "manage": true}),
                ));
            }
            "/pc/library" => {
                let make = self.work(|service| Ok(Arc::new(catalog::library(&service.database)?)));
                self.library.get(make).await?
            }
            "/pc/browse" => {
                let make = self.work(|service| {
                    let (data, images) = catalog::browse(&service.database)?;
                    *lock(&service.images) = images;
                    Ok(Arc::new(data))
                });
                self.browse.get(make).await?
            }
            _ => return Some(Response::empty(404)),
        };
        Some(Response::ok("application/json", data))
    }

    /// Shows the score of the episode's title, or saves the one in `body` first.
    async fn score(self: &Arc<Self>, id: String, body: Option<&[u8]>) -> Option<Response> {
        #[derive(Deserialize)]
        struct Change {
            score: f64,
        }
        let change = match body.map(serde_json::from_slice::<Change>) {
            None => None,
            // The range of the desktop's own field.
            Some(Ok(Change { score })) if (0.0..=100.0).contains(&score) => Some(score),
            Some(_) => return Some(Response::empty(422)),
        };
        let title = self.work(move |service| catalog::title_of(&service.database, &id)).await?;
        let Some((anime, ..)) = title else { return Some(Response::empty(409)) };
        let failed = |message: &str| json!({"state": "failed", "message": message});
        let answer = match timeout(ANILIST_TIME, self.host.score(anime, change)).await {
            Ok(Ok(PhoneScore::Ready(score))) => json!({"state": "ready", "score": score}),
            Ok(Ok(PhoneScore::SignedOut)) => json!({"state": "signedOut"}),
            Ok(Ok(PhoneScore::Unlinked)) => json!({"state": "unlinked"}),
            // The login ran out or was revoked on the website.
            Ok(Err(error)) if error.to_ascii_lowercase().contains("invalid token") => json!({"state": "signedOut"}),
            Ok(Err(error)) => {
                crate::crash_log::log("WARN", &format!("phone score failed: {error}"));
                failed(&error)
            }
            Err(_) => failed("AniList took too long to answer."),
        };
        Some(Response::json(&answer))
    }

    fn running(&self, anime: i64) -> bool {
        matches!(self.host.detection(anime), Some(Detection::Running(_)))
    }

    /// Shows what would be trashed, or trashes it when `confirm` names exactly that.
    fn removal(&self, id: &str, confirm: Option<&str>) -> catalog::Result<Response> {
        let _one = lock(&self.removing);
        let Some(target) = catalog::removal(&self.database, id)? else { return Ok(Response::empty(409)) };
        let Some(confirm) = confirm else {
            return Ok(Response::json(
                &json!({"title": target.title, "count": target.count(), "token": target.token}),
            ));
        };
        if !same(confirm.as_bytes(), target.token.as_bytes()) {
            return Ok(Response::empty(409));
        }
        if self.running(target.anime) {
            return Ok(Response::empty(423));
        }
        let moved = catalog::remove(&self.database, &target, |path| self.host.trash(path))?;
        self.host.library_changed();
        Ok(Response::json(&json!({"moved": moved, "count": target.count()})))
    }

    fn op_ed(&self, id: &str, start: bool) -> catalog::Result<Response> {
        let Some((anime, title, episodes)) = catalog::title_of(&self.database, id)? else {
            return Ok(Response::empty(409));
        };
        let mut started = lock(&self.detecting);
        if start && !self.running(anime) {
            if started.iter().any(|other| self.running(*other)) {
                return Ok(Response::empty(423));
            }
            if episodes < 2 {
                return Ok(Response::empty(422));
            }
            self.host.detect(anime, &title)?;
            started.insert(anime);
        }
        let (state, message) = match self.host.detection(anime) {
            Some(Detection::Running(message)) => ("running", message),
            _ if !started.contains(&anime) => ("idle", "No active job".into()),
            Some(Detection::Failed) => {
                ("failed", "Detection failed. Check PC files and audio tools.".into())
            }
            // Nothing queued means the title already had its results.
            Some(Detection::Done) | None => ("done", "Detection finished".into()),
        };
        Ok(Response::json(&json!({"state": state, "message": message})))
    }
}
