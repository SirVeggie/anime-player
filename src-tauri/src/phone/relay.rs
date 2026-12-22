//! The desktop's side of the relay: one standing connection, and one more per phone
//! connection it announces. The relay only ever sees the bytes of our own TLS.

use std::sync::Arc;
use std::time::{Duration, Instant};

use reqwest::{header, StatusCode, Upgraded};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout};
use tokio_rustls::TlsAcceptor;

use super::files::is_hex;
use super::service::Service;

const SILENCE: Duration = Duration::from_secs(60);
const CONNECT_TIME: Duration = Duration::from_secs(10);
const MAX_STREAMS: usize = 16;
const MAX_LINE: usize = 4096;
const MAX_WAIT: f64 = 60.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Off,
    Connecting,
    Connected,
    /// Trying again soon.
    Unreachable,
    /// The server doesn't know this PC any more.
    Rejected,
}

/// This PC's address on the relay and the key that proves it.
#[derive(Clone, Serialize, Deserialize)]
pub struct Account {
    /// The key is never sent to another server.
    pub site: String,
    pub host: String,
    pub key: String,
}

impl Account {
    pub fn is_valid(&self, site: &str) -> bool {
        self.site == site && is_hex(&self.host, 32) && is_hex(&self.key, 64)
    }
}

pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        // The public server also speaks HTTP/2, which has no Upgrade.
        .http1_only()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIME)
        .tcp_keepalive(Duration::from_secs(30))
        .pool_max_idle_per_host(0)
        .build()
        .map_err(|_| "The connection to the server could not be set up.".to_string())
}

/// Trades an invite code for an account.
pub async fn register(site: &str, invite: &str) -> Result<Account, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Reply {
        host_id: String,
        host_key: String,
    }
    let unreachable = |_| "Can't reach the server. Check your internet connection and try again.".to_string();
    let request = client()?
        .post(format!("{site}/link/v1/hosts"))
        .timeout(Duration::from_secs(20))
        .json(&serde_json::json!({"invite": invite}));
    let response = request.send().await.map_err(unreachable)?;
    match response.status() {
        StatusCode::FORBIDDEN => return Err("That invite doesn't work. It may have been used or cancelled, so ask for a new one.".into()),
        status if status.is_success() => {}
        _ => return Err("The server is busy. Try again later.".into()),
    }
    let reply: Reply = response.json().await.map_err(|_| "The server gave an unexpected answer.")?;
    let account = Account { site: site.into(), host: reply.host_id, key: reply.host_key };
    if !account.is_valid(site) {
        return Err("The server gave an unexpected answer.".into());
    }
    Ok(account)
}

struct Link {
    client: reqwest::Client,
    account: Account,
}

impl Link {
    async fn upgrade(&self, path: &str) -> Result<Upgraded, Status> {
        let Account { site, host, key } = &self.account;
        let request = self
            .client
            .get(format!("{site}/link/v1/{path}"))
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "kinokoi-link")
            .bearer_auth(format!("{host}.{key}"));
        let open = async {
            let response = request.send().await.map_err(|_| Status::Unreachable)?;
            match response.status() {
                StatusCode::SWITCHING_PROTOCOLS => response.upgrade().await.map_err(|_| Status::Unreachable),
                StatusCode::UNAUTHORIZED => Err(Status::Rejected),
                _ => Err(Status::Unreachable),
            }
        };
        timeout(CONNECT_TIME, open).await.unwrap_or(Err(Status::Unreachable))
    }
}

/// Runs until dropped. `report` hears about every change of the standing connection.
pub async fn run(
    account: Account,
    service: Arc<Service>,
    tls: TlsAcceptor,
    report: impl Fn(Status) + Send + 'static,
) {
    let Ok(client) = client() else { return report(Status::Unreachable) };
    let link = Arc::new(Link { client, account });
    // Phone connections outlive a lost standing connection.
    let mut streams = JoinSet::new();
    let mut wait = 2.0;
    report(Status::Connecting);
    loop {
        let ended = match link.upgrade("control").await {
            Ok(control) => {
                report(Status::Connected);
                let since = Instant::now();
                listen(control, &link, &service, &tls, &mut streams).await;
                // Not after a short one: two PCs with a copied account replace each other.
                if since.elapsed() >= SILENCE {
                    wait = 2.0;
                }
                Status::Unreachable
            }
            Err(status) => status,
        };
        report(ended);
        if ended == Status::Rejected {
            wait = MAX_WAIT;
        }
        sleep(Duration::from_secs_f64(wait * (0.5 + jitter() / 2.0))).await;
        wait = (wait * 2.0).min(MAX_WAIT);
    }
}

/// From 0 to 1.
fn jitter() -> f64 {
    let mut byte = [0];
    let _ = getrandom::fill(&mut byte);
    f64::from(byte[0]) / 255.0
}

#[derive(Deserialize)]
struct Message {
    #[serde(rename = "type")]
    kind: String,
    stream: Option<String>,
}

/// Follows the standing connection until it ends or falls silent.
async fn listen(
    control: Upgraded,
    link: &Arc<Link>,
    service: &Arc<Service>,
    tls: &TlsAcceptor,
    streams: &mut JoinSet<()>,
) {
    let (mut read, mut write) = tokio::io::split(control);
    let mut line = Vec::new();
    let mut part = [0; 1024];
    loop {
        let n = match timeout(SILENCE, read.read(&mut part)).await {
            Ok(Ok(n)) if n > 0 => n,
            _ => return,
        };
        for &byte in &part[..n] {
            if byte != b'\n' {
                if line.len() == MAX_LINE {
                    return;
                }
                line.push(byte);
                continue;
            }
            let message = serde_json::from_slice::<Message>(&line).ok();
            line.clear();
            let Some(message) = message else { continue };
            match (&*message.kind, message.stream) {
                ("ping", _) => {
                    let pong = async {
                        write.write_all(b"{\"type\":\"pong\"}\n").await?;
                        write.flush().await
                    };
                    if !matches!(timeout(CONNECT_TIME, pong).await, Ok(Ok(()))) {
                        return;
                    }
                }
                ("open", Some(id)) if is_hex(&id, 32) => {
                    while streams.try_join_next().is_some() {}
                    if streams.len() < MAX_STREAMS {
                        let (link, service, tls) = (link.clone(), service.clone(), tls.clone());
                        streams.spawn(async move {
                            if let Ok(stream) = link.upgrade(&format!("accept/{id}")).await {
                                service.serve(tls, stream).await;
                            }
                        });
                    }
                }
                _ => {}
            }
        }
    }
}
