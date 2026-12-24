//! The little HTTP/1.1 the service needs, with every size and wait bounded.

use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::{timeout, timeout_at, Instant};

const MAX_HEAD: usize = 16 * 1024;
pub const MAX_BODY: usize = 4 * 1024;
/// From the first byte of a request to its last.
const REQUEST_TIME: Duration = Duration::from_secs(10);
/// For each 64 KiB, so a slow phone is fine and a vanished one isn't kept.
const WRITE_TIME: Duration = Duration::from_secs(30);

pub struct Request {
    pub method: String,
    pub path: String,
    pub body: Vec<u8>,
    pub keep_alive: bool,
    headers: Vec<(String, String)>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| &**value)
    }
}

pub enum ReadError {
    Closed,
    /// Answer with this status, then close.
    Refused(u16),
}

/// Reads one request. `buffer` keeps what follows it. `idle` bounds the wait for its first byte.
/// `limit` says how long the body of a request may be, once its head is known.
pub async fn read(
    stream: &mut (impl AsyncRead + Unpin),
    buffer: &mut Vec<u8>,
    idle: Duration,
    limit: impl Fn(&Request) -> usize,
) -> Result<Request, ReadError> {
    if buffer.is_empty() {
        fill(stream, buffer, Instant::now() + idle).await?;
    }
    let deadline = Instant::now() + REQUEST_TIME;
    let end = loop {
        if let Some(at) = buffer.windows(4).position(|part| part == b"\r\n\r\n") {
            break at + 4;
        }
        if buffer.len() >= MAX_HEAD {
            return Err(ReadError::Refused(431));
        }
        fill(stream, buffer, deadline).await?;
    };
    if end > MAX_HEAD {
        return Err(ReadError::Refused(431));
    }
    let (mut request, length) = parse(&buffer[..end]).ok_or(ReadError::Refused(400))?;
    if length > limit(&request) {
        return Err(ReadError::Refused(413));
    }
    while buffer.len() < end + length {
        fill(stream, buffer, deadline).await?;
    }
    request.body = buffer[end..end + length].to_vec();
    buffer.drain(..end + length);
    Ok(request)
}

async fn fill(
    stream: &mut (impl AsyncRead + Unpin),
    buffer: &mut Vec<u8>,
    deadline: Instant,
) -> Result<(), ReadError> {
    let mut part = [0; 4096];
    match timeout_at(deadline, stream.read(&mut part)).await {
        Ok(Ok(n)) if n > 0 => buffer.extend_from_slice(&part[..n]),
        _ => return Err(ReadError::Closed),
    }
    Ok(())
}

/// The request without its body, and how long the body is.
fn parse(head: &[u8]) -> Option<(Request, usize)> {
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut parsed = httparse::Request::new(&mut headers);
    if !parsed.parse(head).ok()?.is_complete() {
        return None;
    }
    let mut list = Vec::new();
    for header in parsed.headers.iter() {
        list.push((header.name.to_string(), std::str::from_utf8(header.value).ok()?.to_string()));
    }
    let mut request = Request {
        method: parsed.method?.to_string(),
        path: parsed.path?.to_string(),
        body: Vec::new(),
        keep_alive: false,
        headers: list,
    };
    let count = |name: &str| request.headers.iter().filter(|(key, _)| key.eq_ignore_ascii_case(name)).count();
    if count("transfer-encoding") > 0 || count("content-length") > 1 {
        return None;
    }
    let length = match request.header("content-length") {
        Some(text) if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) => {
            text.parse().unwrap_or(usize::MAX)
        }
        Some(_) => return None,
        None => 0,
    };
    request.keep_alive = parsed.version == Some(1)
        && !request.header("connection").is_some_and(|value| value.to_ascii_lowercase().contains("close"));
    Some((request, length))
}

pub struct Response {
    pub status: u16,
    kind: &'static str,
    sha: Option<String>,
    body: Arc<Vec<u8>>,
}

impl Response {
    pub fn empty(status: u16) -> Self {
        Self { status, kind: "", sha: None, body: Arc::default() }
    }

    pub fn ok(kind: &'static str, body: impl Into<Arc<Vec<u8>>>) -> Self {
        Self { status: 200, kind, sha: None, body: body.into() }
    }

    pub fn json(value: &impl serde::Serialize) -> Self {
        match serde_json::to_vec(value) {
            Ok(body) => Self::ok("application/json", body),
            Err(_) => Self::empty(503),
        }
    }

    pub fn with_sha(mut self, sha: String) -> Self {
        self.sha = Some(sha);
        self
    }

    pub async fn write(&self, stream: &mut (impl AsyncWrite + Unpin), keep_alive: bool) -> std::io::Result<()> {
        let mut head = format!(
            "HTTP/1.1 {} {}\r\nCache-Control: no-store\r\nContent-Length: {}\r\n",
            self.status,
            reason(self.status),
            self.body.len()
        );
        if !self.kind.is_empty() {
            head += &format!("Content-Type: {}\r\n", self.kind);
        }
        if let Some(sha) = &self.sha {
            head += &format!("X-Chunk-SHA256: {sha}\r\n");
        }
        head += if keep_alive { "\r\n" } else { "Connection: close\r\n\r\n" };
        for part in std::iter::once(head.as_bytes()).chain(self.body.chunks(64 * 1024)) {
            timeout(WRITE_TIME, stream.write_all(part)).await??;
        }
        timeout(WRITE_TIME, stream.flush()).await?
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        413 => "Content Too Large",
        422 => "Unprocessable Content",
        423 => "Locked",
        431 => "Request Header Fields Too Large",
        _ => "Service Unavailable",
    }
}
