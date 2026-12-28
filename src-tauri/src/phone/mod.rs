//! Device access in the UI: lets paired phones browse and copy this library, on the same network and
//! through a relay. Off by default; nothing listens or connects while it is off.
//! Contract: docs/phone-link.md.

mod catalog;
mod files;
mod http;
mod relay;
mod service;
mod sync;
mod transcode;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use rusqlite::{params, OptionalExtension};
use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};
use tokio_rustls::TlsAcceptor;

use relay::{Account, Status};
use service::{lock, Detection, Device, Host, ScoreAnswer, Service};

/// The public server: the install page behind pairing links, and the relay. A build can set
/// it with KINOKOI_SITE. Tests can set the same variable when the app runs.
const SITE: &str = match option_env!("KINOKOI_SITE") {
    Some(site) => site,
    None => "https://kinokoi.sirveggie.com",
};
const DEFAULT_PORT: u16 = 47630;
const ENABLED_KEY: &str = "phone_access_enabled";
const PORT_KEY: &str = "phone_access_port";
const MAX_CONNECTIONS: usize = 64;
const MAX_PER_ADDRESS: usize = 16;

type Result<T> = std::result::Result<T, String>;

pub(crate) fn site() -> String {
    let site = std::env::var("KINOKOI_SITE").ok().filter(|site| !site.is_empty());
    site.unwrap_or_else(|| SITE.into()).trim_end_matches('/').to_string()
}

/// Plain HTTP only ever stays on this PC.
fn is_safe_site(site: &str) -> bool {
    url::Url::parse(site).is_ok_and(|url| {
        url.scheme() == "https"
            || (url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
    })
}

/// The certificate phones pin. Created once: a new one would unpair every phone.
struct Identity {
    fingerprint: String,
    tls: TlsAcceptor,
}

fn identity(path: &Path) -> Result<Identity> {
    let fail = |_| format!("The device access certificate in {} can't be used.", path.display());
    if !path.exists() {
        let made = rcgen::generate_simple_self_signed(["kinokoi.local".to_string()])
            .map_err(|e| format!("Creating the device access certificate failed: {e}"))?;
        let pem = made.cert.pem() + &made.signing_key.serialize_pem();
        files::write_private(path, pem.as_bytes())
            .map_err(|e| format!("Saving the device access certificate failed: {e}"))?;
    }
    let pem = std::fs::read(path).map_err(|e| fail(e.to_string()))?;
    let cert = CertificateDer::from_pem_slice(&pem).map_err(|e| fail(e.to_string()))?;
    let key = PrivateKeyDer::from_pem_slice(&pem).map_err(|e| fail(e.to_string()))?;
    let fingerprint = files::hex(&files::sha256(&cert));
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13, &rustls::version::TLS12])
        .and_then(|builder| builder.with_no_client_auth().with_single_cert(vec![cert], key))
        .map_err(|e| fail(e.to_string()))?;
    Ok(Identity { fingerprint, tls: TlsAcceptor::from(Arc::new(config)) })
}

/// Aborts its task when dropped, which closes that task's sockets.
struct Task(JoinHandle<()>);

impl Task {
    async fn stop(mut self) {
        self.0.abort();
        let _ = (&mut self.0).await;
    }
}

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Running {
    identity: Identity,
    network: Task,
    relay: Option<Task>,
}

pub struct Phone {
    database: PathBuf,
    site: String,
    service: Arc<Service>,
    /// Held while starting or stopping, so quick clicks can't overlap.
    running: tokio::sync::Mutex<Option<Running>>,
    status: Mutex<PhoneStatus>,
}

#[derive(Clone)]
struct PhoneStatus {
    on: bool,
    error: Option<String>,
    relay: Status,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneState {
    on: bool,
    error: Option<String>,
    name: String,
    addresses: Vec<String>,
    /// `off` when this PC has no account on the relay.
    relay: Status,
    devices: Vec<Device>,
}

#[derive(Serialize)]
pub struct Pairing {
    link: String,
    /// Modules per side, without the quiet zone.
    size: usize,
    /// The dark modules as an SVG path.
    path: String,
}

impl Phone {
    fn new(database: PathBuf, name: String, site: String, host: Arc<dyn Host>) -> Result<Arc<Self>> {
        let service = Service::new(database.clone(), name, host).map_err(|e| e.to_string())?;
        let status = Mutex::new(PhoneStatus { on: false, error: None, relay: Status::Off });
        Ok(Arc::new(Self { database, site, service, running: Default::default(), status }))
    }

    fn file(&self, name: &str) -> PathBuf {
        self.database.with_file_name("phone").join(name)
    }

    fn setting(&self, key: &str) -> Result<Option<String>> {
        catalog::write(&self.database)
            .map_err(|e| e.to_string())?
            .query_row("SELECT value FROM settings WHERE key=?1", [key], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())
    }

    fn save_setting(&self, key: &str, value: &str) -> Result<()> {
        catalog::write(&self.database)
            .map_err(|e| e.to_string())?
            .execute(
                "INSERT INTO settings(key,value) VALUES(?1,?2)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![key, value],
            )
            .map(drop)
            .map_err(|e| e.to_string())
    }

    fn account(&self) -> Option<Account> {
        let account: Account = serde_json::from_slice(&std::fs::read(self.file("relay.json")).ok()?).ok()?;
        account.is_valid(&self.site).then_some(account)
    }

    fn update(&self, change: impl FnOnce(&mut PhoneStatus)) {
        change(&mut lock(&self.status));
        self.service.host.phones_changed();
    }

    /// Runs file and database work off the async threads.
    async fn work<T: Send + 'static>(
        self: &Arc<Self>,
        run: impl FnOnce(&Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let phone = self.clone();
        tokio::task::spawn_blocking(move || run(&phone)).await.map_err(|e| e.to_string())?
    }

    async fn state(self: &Arc<Self>) -> Result<PhoneState> {
        self.work(|phone| {
            let PhoneStatus { on, error, relay } = lock(&phone.status).clone();
            Ok(PhoneState {
                on,
                error,
                name: phone.service.name.clone(),
                addresses: phone.service.addresses(),
                relay,
                devices: phone.service.devices(),
            })
        })
        .await
    }

    /// Starts the service if it was on when the app last ran.
    async fn resume(self: Arc<Self>) {
        let enabled = self.work(|phone| phone.setting(ENABLED_KEY)).await;
        if matches!(enabled.as_ref().map(|value| value.as_deref()), Ok(Some("1"))) {
            if let Err(error) = self.start().await {
                crate::crash_log::log("ERROR", &format!("phone access start failed: {error}"));
                self.update(|status| status.error = Some(error));
            }
        }
    }

    async fn set_enabled(self: &Arc<Self>, enabled: bool) -> Result<()> {
        if enabled {
            self.start().await?;
        } else {
            self.stop().await;
        }
        self.work(move |phone| phone.save_setting(ENABLED_KEY, if enabled { "1" } else { "0" })).await
    }

    async fn start(self: &Arc<Self>) -> Result<()> {
        let mut running = self.running.lock().await;
        if running.is_some() {
            return Ok(());
        }
        let (identity, port, account) = self
            .work(|phone| {
                let port = phone.setting(PORT_KEY)?.and_then(|port| port.parse().ok());
                Ok((identity(&phone.file("identity.pem"))?, port, phone.account()))
            })
            .await?;
        let listener = bind(port.unwrap_or(DEFAULT_PORT)).await?;
        let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
        if port != Some(bound) {
            self.work(move |phone| phone.save_setting(PORT_KEY, &bound.to_string())).await?;
        }
        self.service.set_port(bound);
        crate::crash_log::log("INFO", &format!("phone access on, port {bound}"));
        let network = Task(tokio::spawn(accept(listener, self.service.clone(), identity.tls.clone())));
        let relay = account.map(|account| self.connect(account, &identity));
        *running = Some(Running { identity, network, relay });
        drop(running);
        self.update(|status| (status.on, status.error) = (true, None));
        Ok(())
    }

    fn connect(self: &Arc<Self>, account: Account, identity: &Identity) -> Task {
        self.service.set_relay(Some((account.site.clone(), account.host.clone())));
        // The task belongs to `self.running`, so it must not keep `self` alive.
        let phone = Arc::downgrade(self);
        let report = move |relay| {
            if let Some(phone) = phone.upgrade() {
                phone.update(|status| status.relay = relay);
            }
        };
        Task(tokio::spawn(relay::run(account, self.service.clone(), identity.tls.clone(), report)))
    }

    async fn stop(&self) {
        let mut running = self.running.lock().await;
        if let Some(Running { network, relay, .. }) = running.take() {
            network.stop().await;
            if let Some(relay) = relay {
                relay.stop().await;
            }
            crate::crash_log::log("INFO", "phone access off");
        }
        self.service.set_port(0);
        self.service.drop_codes();
        self.update(|status| *status = PhoneStatus { on: false, error: None, relay: Status::Off });
    }

    async fn pairing(self: &Arc<Self>) -> Result<Pairing> {
        let running = self.running.lock().await;
        let cert = running.as_ref().ok_or("Turn on device access first.")?.identity.fingerprint.clone();
        self.work(move |phone| {
            let mut payload = json!({
                "v": 1,
                "name": phone.service.name,
                "cert": cert,
                "addresses": phone.service.addresses(),
                "code": phone.service.new_code().map_err(|e| e.to_string())?,
            });
            if let Some(account) = phone.account() {
                payload["relay"] = json!({"url": account.site, "host": account.host});
            }
            let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.to_string());
            let link = format!("{}/pair#{payload}", phone.site);
            // Low correction keeps the squares large. The screen it is read from isn't damaged.
            let code = qrcode::QrCode::with_error_correction_level(&link, qrcode::EcLevel::L)
                .map_err(|e| format!("The code could not be drawn: {e}"))?;
            let size = code.width();
            let path = code
                .to_colors()
                .iter()
                .enumerate()
                .filter(|(_, color)| **color == qrcode::Color::Dark)
                .map(|(i, _)| format!("M{} {}h1v1h-1z", i % size, i / size))
                .collect();
            Ok(Pairing { link, size, path })
        })
        .await
    }

    async fn join_relay(self: &Arc<Self>, invite: &str) -> Result<()> {
        // Either the code or the whole invite link, SITE/invite#code.
        let invite = invite.rsplit('#').next().unwrap_or_default().trim();
        if invite.is_empty() || invite.len() > 200 {
            return Err("Enter an invite link or code.".into());
        }
        if !is_safe_site(&self.site) {
            return Err("The server address isn't safe to use.".into());
        }
        let mut running = self.running.lock().await;
        let running = running.as_mut().ok_or("Turn on device access first.")?;
        // Registering again would use up the invite and replace a working account.
        if running.relay.is_some() && lock(&self.status).relay != Status::Rejected {
            return Err("This PC is already connected to the server.".into());
        }
        let account = relay::register(&self.site, invite).await?;
        let saved = account.clone();
        self.work(move |phone| {
            let data = serde_json::to_vec(&saved).map_err(|e| e.to_string())?;
            files::write_private(&phone.file("relay.json"), &data)
                .map_err(|e| format!("Saving the server connection failed: {e}"))
        })
        .await?;
        running.relay = Some(self.connect(account, &running.identity));
        Ok(())
    }

    async fn leave_relay(self: &Arc<Self>) -> Result<()> {
        let mut running = self.running.lock().await;
        self.work(|phone| match std::fs::remove_file(phone.file("relay.json")) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        })
        .await?;
        if let Some(relay) = running.as_mut().and_then(|running| running.relay.take()) {
            relay.stop().await;
        }
        self.service.set_relay(None);
        self.update(|status| status.relay = Status::Off);
        Ok(())
    }
}

/// The saved port, then its neighbours, then any free one.
async fn bind(port: u16) -> Result<TcpListener> {
    let mut last = None;
    for port in (0..10).filter_map(|step| port.checked_add(step)).chain([0]) {
        match TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await {
            Ok(listener) => return Ok(listener),
            // Windows also refuses ports it has reserved.
            Err(error) => last = Some(error),
        }
    }
    Err(format!("No network port is free: {}", last.map_or_else(String::new, |e| e.to_string())))
}

/// Counts open connections per address.
#[derive(Clone, Default)]
struct Visitors(Arc<Mutex<HashMap<IpAddr, usize>>>);

struct Visit(Visitors, IpAddr);

impl Visitors {
    fn enter(&self, address: IpAddr) -> Option<Visit> {
        let mut open = lock(&self.0);
        let total: usize = open.values().sum();
        let count = open.entry(address).or_default();
        if total >= MAX_CONNECTIONS || *count >= MAX_PER_ADDRESS {
            return None;
        }
        *count += 1;
        drop(open);
        Some(Visit(self.clone(), address))
    }
}

impl Drop for Visit {
    fn drop(&mut self) {
        let mut open = lock(&self.0 .0);
        if let Some(count) = open.get_mut(&self.1) {
            *count -= 1;
            if *count == 0 {
                open.remove(&self.1);
            }
        }
    }
}

async fn accept(listener: TcpListener, service: Arc<Service>, tls: TlsAcceptor) {
    let visitors = Visitors::default();
    let mut connections = JoinSet::new();
    loop {
        let (stream, address) = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(accepted) => accepted,
                Err(_) => {
                    // Out of sockets, or the caller was gone already.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
            },
            Some(_) = connections.join_next() => continue,
        };
        let Some(visit) = visitors.enter(address.ip()) else { continue };
        let _ = stream.set_nodelay(true);
        let (service, tls) = (service.clone(), tls.clone());
        connections.spawn(async move {
            let _visit = visit;
            service.serve(tls, stream).await;
        });
    }
}

fn computer_name() -> String {
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").ok();
    #[cfg(not(windows))]
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname").ok();
    let name = name.map(|name| name.trim().chars().take(60).collect::<String>());
    name.filter(|name| !name.is_empty()).unwrap_or_else(|| "My PC".into())
}

struct App(AppHandle);

impl Host for App {
    fn detect(&self, anime: i64, title: &str) -> Result<()> {
        let jobs = self.0.state::<crate::jobs::JobsState>();
        let db = self.0.state::<crate::db::AppDatabase>();
        let mut manager = jobs.manager.lock().map_err(|e| e.to_string())?;
        let request = crate::jobs::EnqueueOpEdDetectJob {
            anime_id: anime,
            priority: crate::jobs::JobPriority::High,
            anime_title: Some(title.to_string()),
        };
        manager.enqueue_op_ed_detect(&db, request).map(drop)
    }

    fn detection(&self, anime: i64) -> Option<Detection> {
        use crate::jobs::JobStatus;
        let jobs = self.0.state::<crate::jobs::JobsState>();
        let (status, message) = jobs.manager.lock().ok()?.op_ed_progress(anime)?;
        Some(match status {
            JobStatus::Queued | JobStatus::Running => Detection::Running(message),
            JobStatus::Done => Detection::Done,
            JobStatus::Failed | JobStatus::Canceled => Detection::Failed,
        })
    }

    fn trash(&self, path: &Path) -> Result<()> {
        crate::library::move_path_to_trash(path)
    }

    fn score(&self, anime: i64, change: Option<f64>) -> ScoreAnswer<'_> {
        Box::pin(async move {
            let db = self.0.state::<crate::db::AppDatabase>();
            crate::anilist::phone_score(&db, anime, change).await
        })
    }

    fn library_changed(&self) {
        crate::library_ops::notify_library_changed(&self.0, "phone");
    }

    fn phones_changed(&self) {
        let _ = self.0.emit("phone://changed", ());
    }
}

/// Called once at startup. Starts the service only if the user turned it on.
pub fn init(app: &AppHandle) {
    let database = app.state::<crate::db::AppDatabase>().path().clone();
    match Phone::new(database, computer_name(), site(), Arc::new(App(app.clone()))) {
        Ok(phone) => {
            app.manage(phone.clone());
            tauri::async_runtime::spawn(phone.resume());
        }
        Err(error) => crate::crash_log::log("ERROR", &format!("phone access unavailable: {error}")),
    }
}

/// Closes phone connections before the app exits.
pub fn shut_down(app: &AppHandle) {
    if let Some(phone) = app.try_state::<Arc<Phone>>() {
        let phone = phone.inner().clone();
        let _ = tauri::async_runtime::block_on(async move {
            tokio::time::timeout(Duration::from_secs(2), phone.stop()).await
        });
    }
}

#[tauri::command]
pub async fn phone_get_state(phone: State<'_, Arc<Phone>>) -> Result<PhoneState> {
    phone.state().await
}

#[tauri::command]
pub async fn phone_set_enabled(phone: State<'_, Arc<Phone>>, enabled: bool) -> Result<PhoneState> {
    phone.set_enabled(enabled).await?;
    phone.state().await
}

#[tauri::command]
pub async fn phone_create_pairing(phone: State<'_, Arc<Phone>>) -> Result<Pairing> {
    phone.pairing().await
}

#[tauri::command]
pub async fn phone_remove_device(phone: State<'_, Arc<Phone>>, id: String) -> Result<PhoneState> {
    phone.work(move |phone| phone.service.remove_device(&id).map_err(|e| e.to_string())).await?;
    phone.state().await
}

#[tauri::command]
pub async fn phone_connect_relay(phone: State<'_, Arc<Phone>>, invite: String) -> Result<PhoneState> {
    phone.join_relay(&invite).await?;
    phone.state().await
}

#[tauri::command]
pub async fn phone_disconnect_relay(phone: State<'_, Arc<Phone>>) -> Result<PhoneState> {
    phone.leave_relay().await?;
    phone.state().await
}
