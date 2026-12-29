//! Stateless, ephemeral in-memory HTTP/1.1 Rendezvous signaling relay server.
//!
//! Stores only validated compact `JC1:`/`JA1:` signaling payloads in memory with a
//! configurable TTL (default 60 seconds), lazy + background expiration cleanup,
//! constant-time token/secret verification, bounded session & payload caps, and
//! per-IP sliding-window rate limiting.

use crate::protocol::{
    CreateSessionRequest, CreateSessionResponse, DEFAULT_MAX_ANSWERS_PER_SESSION,
    DEFAULT_MAX_PAYLOAD_BYTES, DEFAULT_MAX_POLL_WAIT_MS, DEFAULT_MAX_SESSIONS, DEFAULT_TTL_SECS,
    DeleteSessionResponse, ErrorResponse, GetSessionResponse, HEADER_HOST_SECRET, HEADER_TOKEN,
    HealthResponse, PollAnswersResponse, RelayError, SubmitAnswerRequest, SubmitAnswerResponse,
    constant_time_eq, generate_secret_token, generate_session_code, validate_compact_answer,
    validate_compact_invite,
};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, Semaphore, watch};
use tokio::task::JoinHandle;

const MAX_HEADER_BYTES: usize = 8_192;
const MAX_HEADER_COUNT: usize = 64;
const MAX_TRACKED_RATE_LIMIT_IPS: usize = 10_000;
const DEFAULT_TRUSTED_PROXY_HOPS: usize = 1;
const DEFAULT_MAX_LONG_POLLS_PER_SESSION: usize = 4;
const DEFAULT_MAX_LONG_POLLS_PER_IP: usize = 16;

/// Configuration for [`RelayServer`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayServerConfig {
    /// Socket address to bind (`127.0.0.1:0` for ephemeral test ports).
    pub bind_addr: SocketAddr,
    /// Ephemeral session TTL before automatic expiry (default: 60 seconds).
    pub session_ttl: Duration,
    /// Interval for background expired-session and rate-limit table reaping.
    pub cleanup_interval: Duration,
    /// Maximum active sessions held in memory simultaneously.
    pub max_sessions: usize,
    /// Maximum HTTP request body size in bytes (`<= 2048` by default).
    pub max_payload_bytes: usize,
    /// Maximum queued guest answers retained per session.
    pub max_answers_per_session: usize,
    /// Upper cap on `?wait_ms=...` long-polling waits.
    pub max_poll_wait: Duration,
    /// Maximum requests allowed per IP within `rate_limit_window`.
    pub rate_limit_max_requests: usize,
    /// Sliding window duration for per-IP rate limiting.
    pub rate_limit_window: Duration,
    /// Socket read timeout while receiving HTTP headers and body.
    pub request_read_timeout: Duration,
    /// Maximum concurrent TCP connections accepted simultaneously.
    pub max_concurrent_connections: usize,
    /// Trust `X-Forwarded-For` header for client IP extraction (only enable behind a trusted proxy).
    pub trust_forwarded_for: bool,
    /// Number of trusted reverse-proxy hops appended to `X-Forwarded-For` (default: 1 = right-most hop).
    pub trusted_proxy_hops: usize,
    /// Maximum concurrent blocking long-poll (`?wait_ms=...`) waiters per session.
    pub max_long_polls_per_session: usize,
    /// Maximum concurrent blocking long-poll (`?wait_ms=...`) waiters per client IP.
    pub max_long_polls_per_ip: usize,
    /// Optional CORS origin allowlist. Empty allows `*` for backwards compatibility.
    pub allowed_origins: Vec<String>,
}

impl Default for RelayServerConfig {
    fn default() -> Self {
        Self {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 8787)),
            session_ttl: Duration::from_secs(DEFAULT_TTL_SECS),
            cleanup_interval: Duration::from_secs(5),
            max_sessions: DEFAULT_MAX_SESSIONS,
            max_payload_bytes: DEFAULT_MAX_PAYLOAD_BYTES,
            max_answers_per_session: DEFAULT_MAX_ANSWERS_PER_SESSION,
            max_poll_wait: Duration::from_millis(DEFAULT_MAX_POLL_WAIT_MS),
            rate_limit_max_requests: 60,
            rate_limit_window: Duration::from_secs(10),
            request_read_timeout: Duration::from_secs(5),
            max_concurrent_connections: 512,
            trust_forwarded_for: false,
            trusted_proxy_hops: DEFAULT_TRUSTED_PROXY_HOPS,
            max_long_polls_per_session: DEFAULT_MAX_LONG_POLLS_PER_SESSION,
            max_long_polls_per_ip: DEFAULT_MAX_LONG_POLLS_PER_IP,
            allowed_origins: Vec::new(),
        }
    }
}

struct SessionEntry {
    invite: String,
    token: String,
    host_secret: String,
    answers: VecDeque<String>,
    expires_at: Instant,
    notify: Arc<Notify>,
}

#[derive(Default)]
struct RelayState {
    sessions: HashMap<String, SessionEntry>,
    rate_limits: HashMap<IpAddr, VecDeque<Instant>>,
    active_long_polls_by_ip: HashMap<IpAddr, usize>,
    active_long_polls_by_session: HashMap<String, usize>,
}

impl RelayState {
    fn prune_expired_sessions(&mut self, now: Instant) {
        self.sessions.retain(|_, entry| {
            if now >= entry.expires_at {
                entry.notify.notify_waiters();
                false
            } else {
                true
            }
        });
    }

    fn prune_rate_limits(&mut self, now: Instant, window: Duration) {
        self.rate_limits.retain(|_, stamps| {
            while let Some(&front) = stamps.front() {
                if now.saturating_duration_since(front) >= window {
                    stamps.pop_front();
                } else {
                    break;
                }
            }
            !stamps.is_empty()
        });

        self.evict_excess_rate_limits(MAX_TRACKED_RATE_LIMIT_IPS);
    }

    fn evict_excess_rate_limits(&mut self, max_entries: usize) {
        if self.rate_limits.len() <= max_entries {
            return;
        }
        // Evict least-active entries first (fewest hits, then oldest last-seen)
        // so one-shot spoofed IP floods cannot evict actively rate-limited abusers.
        let excess = self.rate_limits.len() - max_entries;
        let mut candidates: Vec<(usize, Option<Instant>, IpAddr)> = self
            .rate_limits
            .iter()
            .map(|(&ip, stamps)| (stamps.len(), stamps.back().copied(), ip))
            .collect();
        candidates.sort_by_key(|&(count, last_seen, _)| (count, last_seen));
        for (_, _, ip) in candidates.into_iter().take(excess) {
            self.rate_limits.remove(&ip);
        }
    }

    fn check_rate_limit(
        &mut self,
        ip: IpAddr,
        now: Instant,
        max_requests: usize,
        window: Duration,
    ) -> Result<(), u64> {
        if max_requests == 0 {
            return Err(window.as_secs().max(1));
        }

        if self.rate_limits.len() >= MAX_TRACKED_RATE_LIMIT_IPS
            && !self.rate_limits.contains_key(&ip)
        {
            self.prune_rate_limits(now, window);
            self.evict_excess_rate_limits(MAX_TRACKED_RATE_LIMIT_IPS.saturating_sub(1));
        }

        let stamps = self.rate_limits.entry(ip).or_default();
        while let Some(&front) = stamps.front() {
            if now.saturating_duration_since(front) >= window {
                stamps.pop_front();
            } else {
                break;
            }
        }

        if stamps.len() >= max_requests {
            let retry_after = stamps
                .front()
                .map(|&oldest| {
                    window
                        .saturating_sub(now.saturating_duration_since(oldest))
                        .as_secs()
                        .max(1)
                })
                .unwrap_or(1);
            return Err(retry_after);
        }

        stamps.push_back(now);
        Ok(())
    }

    fn try_acquire_long_poll(
        &mut self,
        ip: IpAddr,
        code: &str,
        max_per_ip: usize,
        max_per_session: usize,
    ) -> bool {
        let ip_count = self.active_long_polls_by_ip.get(&ip).copied().unwrap_or(0);
        if ip_count >= max_per_ip {
            return false;
        }
        let session_count = self
            .active_long_polls_by_session
            .get(code)
            .copied()
            .unwrap_or(0);
        if session_count >= max_per_session {
            return false;
        }
        self.active_long_polls_by_ip.insert(ip, ip_count + 1);
        self.active_long_polls_by_session
            .insert(code.to_string(), session_count + 1);
        true
    }
}

fn decrement_counter<K>(map: &mut HashMap<K, usize>, key: &K)
where
    K: Eq + std::hash::Hash,
{
    if let Some(count) = map.get_mut(key) {
        if *count <= 1 {
            map.remove(key);
        } else {
            *count -= 1;
        }
    }
}

struct LongPollGuard {
    state: Arc<Mutex<RelayState>>,
    ip: IpAddr,
    code: String,
}

impl Drop for LongPollGuard {
    fn drop(&mut self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        decrement_counter(&mut guard.active_long_polls_by_ip, &self.ip);
        decrement_counter(&mut guard.active_long_polls_by_session, &self.code);
    }
}

/// Ephemeral in-memory HTTP/1.1 Rendezvous signaling relay server.
pub struct RelayServer {
    listener: TcpListener,
    local_addr: SocketAddr,
    config: Arc<RelayServerConfig>,
    state: Arc<Mutex<RelayState>>,
    conn_limit: Arc<Semaphore>,
}

/// Handle to a background [`RelayServer`] spawned via [`RelayServer::spawn`].
///
/// Dropping this handle signals background tasks to shut down cleanly.
pub struct RelayServerHandle {
    local_addr: SocketAddr,
    state: Arc<Mutex<RelayState>>,
    shutdown_tx: watch::Sender<bool>,
    accept_task: Option<JoinHandle<()>>,
    reaper_task: Option<JoinHandle<()>>,
}

impl RelayServer {
    /// Bind the relay server TCP listener on `config.bind_addr`.
    pub async fn bind(config: RelayServerConfig) -> Result<Self, RelayError> {
        let listener = TcpListener::bind(config.bind_addr)
            .await
            .map_err(|e| RelayError::Transport(format!("failed to bind relay listener: {e}")))?;
        let local_addr = listener.local_addr().map_err(|e| {
            RelayError::Transport(format!("failed to read relay local address: {e}"))
        })?;
        let conn_limit = Arc::new(Semaphore::new(config.max_concurrent_connections.max(1)));
        Ok(Self {
            listener,
            local_addr,
            config: Arc::new(config),
            state: Arc::new(Mutex::new(RelayState::default())),
            conn_limit,
        })
    }

    /// Return the actual bound socket address (useful when bound to port `0`).
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Return the HTTP base URL (`http://<ip>:<port>`) for connecting clients.
    pub fn base_url(&self) -> String {
        format!("http://{}", self.local_addr)
    }

    /// Spawn the server accept loop and background TTL reaper on the current Tokio runtime.
    pub fn spawn(self) -> RelayServerHandle {
        let local_addr = self.local_addr;
        let state = self.state.clone();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let reaper_state = self.state.clone();
        let reaper_config = self.config.clone();
        let mut reaper_shutdown = shutdown_rx.clone();
        let reaper_task = tokio::spawn(async move {
            run_reaper(reaper_state, reaper_config, &mut reaper_shutdown).await;
        });

        let accept_task = tokio::spawn(async move {
            run_accept_loop(self, shutdown_rx).await;
        });

        RelayServerHandle {
            local_addr,
            state,
            shutdown_tx,
            accept_task: Some(accept_task),
            reaper_task: Some(reaper_task),
        }
    }

    /// Run the server until `shutdown` resolves, then tear down background tasks.
    pub async fn serve(self, shutdown: impl Future<Output = ()>) -> Result<(), RelayError> {
        let handle = self.spawn();
        shutdown.await;
        handle.shutdown().await;
        Ok(())
    }
}

impl RelayServerHandle {
    /// Return the bound socket address of the running server.
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    /// Return the HTTP base URL (`http://<ip>:<port>`) of the running server.
    pub fn base_url(&self) -> String {
        format!("http://{}", self.local_addr)
    }

    /// Count currently active (non-expired) sessions after pruning expired entries.
    pub fn active_session_count(&self) -> usize {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.prune_expired_sessions(Instant::now());
        guard.sessions.len()
    }

    /// Signal the server to stop and await completion of the accept and reaper tasks.
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.accept_task.take() {
            let _ = task.await;
        }
        if let Some(task) = self.reaper_task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for RelayServerHandle {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(task) = self.accept_task.take() {
            task.abort();
        }
        if let Some(task) = self.reaper_task.take() {
            task.abort();
        }
    }
}

async fn run_reaper(
    state: Arc<Mutex<RelayState>>,
    config: Arc<RelayServerConfig>,
    shutdown_rx: &mut watch::Receiver<bool>,
) {
    let half_ttl = config.session_ttl / 2;
    let interval = config
        .cleanup_interval
        .min(half_ttl.max(Duration::from_millis(10)))
        .max(Duration::from_millis(10));
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            _ = ticker.tick() => {
                let now = Instant::now();
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                guard.prune_expired_sessions(now);
                guard.prune_rate_limits(now, config.rate_limit_window);
            }
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }
}

async fn run_accept_loop(server: RelayServer, mut shutdown_rx: watch::Receiver<bool>) {
    loop {
        tokio::select! {
            accepted = server.listener.accept() => {
                let Ok((stream, peer_addr)) = accepted else {
                    continue;
                };
                let Ok(permit) = server.conn_limit.clone().try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let state = server.state.clone();
                let config = server.config.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    handle_connection(stream, peer_addr, state, config).await;
                });
            }
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }
}

struct HttpRequest {
    method: String,
    path: String,
    query: Option<String>,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OriginHeader {
    Absent,
    Single(String),
    Multiple,
}

impl HttpRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn origin_header(&self) -> OriginHeader {
        let mut iter = self
            .headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("origin"))
            .map(|(_, v)| v.as_str());
        let Some(first) = iter.next() else {
            return OriginHeader::Absent;
        };
        if iter.next().is_some() {
            OriginHeader::Multiple
        } else {
            OriginHeader::Single(first.to_string())
        }
    }

    fn query_param(&self, key: &str) -> Option<&str> {
        let query = self.query.as_deref()?;
        for pair in query.split('&') {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            if k == key {
                return Some(v);
            }
        }
        None
    }
}

struct HttpResponse {
    status: u16,
    reason: &'static str,
    body: Vec<u8>,
    extra_headers: Vec<(String, String)>,
}

impl HttpResponse {
    fn json<T: Serialize>(status: u16, reason: &'static str, payload: &T) -> Self {
        match serde_json::to_vec(payload) {
            Ok(body) => Self {
                status,
                reason,
                body,
                extra_headers: Vec::new(),
            },
            Err(_) => Self {
                status: 500,
                reason: "Internal Server Error",
                body: br#"{"error":"serialization error","code":"internal_error"}"#.to_vec(),
                extra_headers: Vec::new(),
            },
        }
    }

    fn error(status: u16, reason: &'static str, code: &str, detail: impl Into<String>) -> Self {
        Self::json(
            status,
            reason,
            &ErrorResponse {
                error: detail.into(),
                code: code.to_string(),
            },
        )
    }

    fn no_content() -> Self {
        Self {
            status: 204,
            reason: "No Content",
            body: Vec::new(),
            extra_headers: Vec::new(),
        }
    }

    fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.extra_headers.push((name.into(), value.into()));
        self
    }
}

enum ReadRequestError {
    BadRequest(String),
    NotImplemented(String),
    PayloadTooLarge(String),
    LengthRequired,
    Timeout,
    Io,
}

async fn handle_connection(
    mut stream: TcpStream,
    peer_addr: SocketAddr,
    state: Arc<Mutex<RelayState>>,
    config: Arc<RelayServerConfig>,
) {
    let _ = stream.set_nodelay(true);
    let (response, origin_header) = match read_http_request(&mut stream, &config).await {
        Ok(req) => {
            let origin_header = req.origin_header();
            let Some(resp) = route_request(req, peer_addr, &mut stream, &state, &config).await
            else {
                return;
            };
            (resp, origin_header)
        }
        Err(ReadRequestError::PayloadTooLarge(msg)) => (
            HttpResponse::error(413, "Payload Too Large", "payload_too_large", msg),
            OriginHeader::Absent,
        ),
        Err(ReadRequestError::LengthRequired) => (
            HttpResponse::error(
                411,
                "Length Required",
                "length_required",
                "Content-Length header is required",
            ),
            OriginHeader::Absent,
        ),
        Err(ReadRequestError::NotImplemented(msg)) => (
            HttpResponse::error(501, "Not Implemented", "not_implemented", msg),
            OriginHeader::Absent,
        ),
        Err(ReadRequestError::BadRequest(msg)) => (
            HttpResponse::error(400, "Bad Request", "bad_request", msg),
            OriginHeader::Absent,
        ),
        Err(ReadRequestError::Timeout) => (
            HttpResponse::error(408, "Request Timeout", "request_timeout", "read timed out"),
            OriginHeader::Absent,
        ),
        Err(ReadRequestError::Io) => return,
    };

    let _ = write_http_response(&mut stream, response, &origin_header, &config).await;
    let _ = stream.shutdown().await;
}

fn is_http_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        )
}

fn is_valid_header_value(value: &str) -> bool {
    !value.bytes().any(|b| (b < 0x20 && b != b'\t') || b == 0x7f)
}

async fn read_http_request(
    stream: &mut TcpStream,
    config: &RelayServerConfig,
) -> Result<HttpRequest, ReadRequestError> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];

    let header_end = tokio::time::timeout(config.request_read_timeout, async {
        loop {
            if let Some(pos) = find_double_crlf(&buf) {
                return Ok(pos);
            }
            if buf.len() >= MAX_HEADER_BYTES {
                return Err(ReadRequestError::BadRequest(
                    "HTTP headers exceeded 8 KiB limit".to_string(),
                ));
            }
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|_| ReadRequestError::Io)?;
            if n == 0 {
                return Err(ReadRequestError::Io);
            }
            buf.extend_from_slice(&tmp[..n]);
        }
    })
    .await
    .map_err(|_| ReadRequestError::Timeout)??;

    let header_bytes = &buf[..header_end];
    let remainder = &buf[header_end + 4..];

    let header_str = std::str::from_utf8(header_bytes)
        .map_err(|_| ReadRequestError::BadRequest("non-UTF8 HTTP headers".to_string()))?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| ReadRequestError::BadRequest("missing request line".to_string()))?;
    if request_line.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(ReadRequestError::BadRequest(
            "control characters in HTTP request line".to_string(),
        ));
    }

    let mut req_parts = request_line.split(' ');
    let method_raw = req_parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ReadRequestError::BadRequest("missing HTTP method".to_string()))?;
    if !method_raw.bytes().all(is_http_token_char) {
        return Err(ReadRequestError::BadRequest(
            "invalid HTTP method token".to_string(),
        ));
    }
    let method = method_raw.to_ascii_uppercase();
    let target = req_parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ReadRequestError::BadRequest("missing request target".to_string()))?;
    let version = req_parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ReadRequestError::BadRequest("missing HTTP version".to_string()))?;
    if req_parts.next().is_some() || !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
        return Err(ReadRequestError::BadRequest(
            "unsupported HTTP request line".to_string(),
        ));
    }

    let (path_raw, query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q.to_string())),
        None => (target, None),
    };
    if !path_raw.starts_with('/') {
        return Err(ReadRequestError::BadRequest(
            "request target must be origin-form".to_string(),
        ));
    }

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if headers.len() >= MAX_HEADER_COUNT {
            return Err(ReadRequestError::BadRequest(
                "too many HTTP headers".to_string(),
            ));
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(ReadRequestError::BadRequest(
                "malformed HTTP header line".to_string(),
            ));
        };
        // Reject empty header names, leading whitespace, whitespace before colon, and non-tchar bytes.
        if name.is_empty() || !name.bytes().all(is_http_token_char) {
            return Err(ReadRequestError::BadRequest(
                "invalid HTTP header name".to_string(),
            ));
        }
        if !is_valid_header_value(value) {
            return Err(ReadRequestError::BadRequest(
                "control characters in HTTP header value".to_string(),
            ));
        }
        let clean_name = name.to_ascii_lowercase();
        let clean_value = value.trim_matches([' ', '\t']).to_string();
        headers.push((clean_name, clean_value));
    }

    let te_values: Vec<&str> = headers
        .iter()
        .filter(|(k, _)| k == "transfer-encoding")
        .map(|(_, v)| v.as_str())
        .collect();
    let cl_values: Vec<&str> = headers
        .iter()
        .filter(|(k, _)| k == "content-length")
        .map(|(_, v)| v.as_str())
        .collect();

    // RFC 9112 §6.3: reject messages containing both Transfer-Encoding and Content-Length.
    if !te_values.is_empty() && !cl_values.is_empty() {
        return Err(ReadRequestError::BadRequest(
            "conflicting Transfer-Encoding and Content-Length headers".to_string(),
        ));
    }

    // RFC 9112 §6.3: reject duplicate/conflicting Content-Length headers.
    if cl_values.len() > 1 {
        return Err(ReadRequestError::BadRequest(
            "duplicate Content-Length headers are not allowed".to_string(),
        ));
    }

    // RFC 9112 §6.1: accept only a single Transfer-Encoding: chunked coding.
    let is_chunked = if te_values.is_empty() {
        false
    } else if te_values.len() == 1 && te_values[0].eq_ignore_ascii_case("chunked") {
        true
    } else {
        return Err(ReadRequestError::NotImplemented(
            "unsupported Transfer-Encoding header".to_string(),
        ));
    };

    let content_length = match cl_values.first() {
        Some(&v) => {
            if v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ReadRequestError::BadRequest(
                    "invalid Content-Length header".to_string(),
                ));
            }
            let parsed = v.parse::<usize>().map_err(|_| {
                ReadRequestError::BadRequest("invalid Content-Length header".to_string())
            })?;
            Some(parsed)
        }
        None => None,
    };

    if let Some(len) = content_length
        && len > config.max_payload_bytes
    {
        return Err(ReadRequestError::PayloadTooLarge(format!(
            "request body size {len} exceeds maximum {} bytes",
            config.max_payload_bytes
        )));
    }

    let expects_continue = headers
        .iter()
        .any(|(k, v)| k == "expect" && v.eq_ignore_ascii_case("100-continue"));
    if expects_continue {
        stream
            .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
            .await
            .map_err(|_| ReadRequestError::Io)?;
    }

    let body = if is_chunked {
        read_chunked_body(
            stream,
            remainder,
            config.max_payload_bytes,
            config.request_read_timeout,
        )
        .await?
    } else if let Some(len) = content_length {
        read_fixed_body(stream, remainder, len, config.request_read_timeout).await?
    } else if method == "POST" || method == "PUT" || method == "PATCH" {
        return Err(ReadRequestError::LengthRequired);
    } else {
        Vec::new()
    };

    Ok(HttpRequest {
        method,
        path: path_raw.to_string(),
        query,
        headers,
        body,
    })
}

async fn read_fixed_body(
    stream: &mut TcpStream,
    remainder: &[u8],
    len: usize,
    timeout: Duration,
) -> Result<Vec<u8>, ReadRequestError> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut body = Vec::with_capacity(len);
    let take = remainder.len().min(len);
    body.extend_from_slice(&remainder[..take]);
    if body.len() >= len {
        return Ok(body);
    }

    tokio::time::timeout(timeout, async {
        let mut chunk = [0u8; 1024];
        while body.len() < len {
            let needed = (len - body.len()).min(chunk.len());
            let n = stream
                .read(&mut chunk[..needed])
                .await
                .map_err(|_| ReadRequestError::Io)?;
            if n == 0 {
                return Err(ReadRequestError::BadRequest(
                    "unexpected EOF before Content-Length bytes received".to_string(),
                ));
            }
            body.extend_from_slice(&chunk[..n]);
        }
        Ok(body)
    })
    .await
    .map_err(|_| ReadRequestError::Timeout)?
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    remainder: &[u8],
    max_bytes: usize,
    timeout: Duration,
) -> Result<Vec<u8>, ReadRequestError> {
    let mut raw = remainder.to_vec();
    let mut decoded = Vec::new();
    let mut tmp = [0u8; 1024];

    tokio::time::timeout(timeout, async {
        loop {
            while !raw.windows(2).any(|w| w == b"\r\n") {
                if raw.len() > MAX_HEADER_BYTES {
                    return Err(ReadRequestError::BadRequest(
                        "chunk header line too large".to_string(),
                    ));
                }
                let n = stream
                    .read(&mut tmp)
                    .await
                    .map_err(|_| ReadRequestError::Io)?;
                if n == 0 {
                    return Err(ReadRequestError::BadRequest(
                        "unexpected EOF in chunked body".to_string(),
                    ));
                }
                raw.extend_from_slice(&tmp[..n]);
            }

            let line_end = raw
                .windows(2)
                .position(|w| w == b"\r\n")
                .ok_or_else(|| ReadRequestError::BadRequest("invalid chunk header".to_string()))?;
            let size_line = std::str::from_utf8(&raw[..line_end])
                .map_err(|_| ReadRequestError::BadRequest("non-UTF8 chunk size".to_string()))?;
            let size_part = size_line.split(';').next().unwrap_or("");
            if size_part.starts_with([' ', '\t']) {
                return Err(ReadRequestError::BadRequest(
                    "leading whitespace before chunk size".to_string(),
                ));
            }
            let size_hex = size_part.trim_end_matches([' ', '\t']);
            if size_hex.is_empty() || !size_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(ReadRequestError::BadRequest(
                    "invalid chunk size hex".to_string(),
                ));
            }
            let chunk_len = usize::from_str_radix(size_hex, 16)
                .map_err(|_| ReadRequestError::BadRequest("invalid chunk size hex".to_string()))?;
            raw.drain(..line_end + 2);

            if chunk_len == 0 {
                while raw.len() < 2 {
                    let n = stream
                        .read(&mut tmp)
                        .await
                        .map_err(|_| ReadRequestError::Io)?;
                    if n == 0 {
                        return Err(ReadRequestError::BadRequest(
                            "unexpected EOF in chunk terminator".to_string(),
                        ));
                    }
                    raw.extend_from_slice(&tmp[..n]);
                }
                if &raw[..2] != b"\r\n" {
                    return Err(ReadRequestError::BadRequest(
                        "invalid chunk terminator".to_string(),
                    ));
                }
                return Ok(decoded);
            }
            let Some(new_total) = decoded.len().checked_add(chunk_len) else {
                return Err(ReadRequestError::BadRequest(
                    "chunk size overflows platform bounds".to_string(),
                ));
            };
            let Some(needed) = chunk_len.checked_add(2) else {
                return Err(ReadRequestError::BadRequest(
                    "chunk size overflows platform bounds".to_string(),
                ));
            };
            if new_total > max_bytes {
                return Err(ReadRequestError::PayloadTooLarge(format!(
                    "chunked body exceeds maximum {max_bytes} bytes"
                )));
            }

            while raw.len() < needed {
                let n = stream
                    .read(&mut tmp)
                    .await
                    .map_err(|_| ReadRequestError::Io)?;
                if n == 0 {
                    return Err(ReadRequestError::BadRequest(
                        "unexpected EOF inside chunk payload".to_string(),
                    ));
                }
                raw.extend_from_slice(&tmp[..n]);
            }

            if &raw[chunk_len..needed] != b"\r\n" {
                return Err(ReadRequestError::BadRequest(
                    "missing CRLF after chunk data".to_string(),
                ));
            }
            decoded.extend_from_slice(&raw[..chunk_len]);
            raw.drain(..needed);
        }
    })
    .await
    .map_err(|_| ReadRequestError::Timeout)?
}

async fn route_request(
    req: HttpRequest,
    peer_addr: SocketAddr,
    stream: &mut TcpStream,
    state: &Arc<Mutex<RelayState>>,
    config: &RelayServerConfig,
) -> Option<HttpResponse> {
    let segments: Vec<&str> = req
        .path
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();

    if segments.as_slice() == ["healthz"] && req.method != "OPTIONS" {
        if req.method != "GET" {
            return Some(method_not_allowed("GET"));
        }
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        guard.prune_expired_sessions(Instant::now());
        return Some(HttpResponse::json(
            200,
            "OK",
            &HealthResponse {
                status: "ok".to_string(),
                active_sessions: guard.sessions.len(),
            },
        ));
    }

    // Enforce per-IP sliding-window rate limit across OPTIONS preflight and /v1/... endpoints.
    let client_ip = extract_client_ip(
        peer_addr,
        &req,
        config.trust_forwarded_for,
        config.trusted_proxy_hops,
    );
    {
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(retry_after) = guard.check_rate_limit(
            client_ip,
            Instant::now(),
            config.rate_limit_max_requests,
            config.rate_limit_window,
        ) {
            return Some(
                HttpResponse::error(
                    429,
                    "Too Many Requests",
                    "rate_limited",
                    format!("rate limit exceeded; retry after {retry_after}s"),
                )
                .with_header("Retry-After", retry_after.to_string()),
            );
        }
    }

    match req.origin_header() {
        OriginHeader::Multiple => {
            return Some(HttpResponse::error(
                403,
                "Forbidden",
                "origin_not_allowed",
                "multiple Origin headers are not allowed",
            ));
        }
        OriginHeader::Single(origin) => {
            if !config.allowed_origins.is_empty()
                && resolve_allowed_origin(&config.allowed_origins, &origin).is_none()
            {
                return Some(HttpResponse::error(
                    403,
                    "Forbidden",
                    "origin_not_allowed",
                    "Origin is not allowed by relay CORS policy",
                ));
            }
        }
        OriginHeader::Absent => {}
    }

    if req.method == "OPTIONS" {
        return Some(HttpResponse::no_content());
    }

    match segments.as_slice() {
        ["v1", "sessions"] => Some(match req.method.as_str() {
            "POST" => handle_create_session(req, state, config),
            _ => method_not_allowed("POST"),
        }),
        ["v1", "sessions", raw_code] => {
            let code = normalize_code_lookup(raw_code);
            Some(match req.method.as_str() {
                "GET" => handle_get_session(&req, &code, state),
                "DELETE" => handle_delete_session(&req, &code, state),
                _ => method_not_allowed("GET, DELETE"),
            })
        }
        ["v1", "sessions", raw_code, "answers"] => {
            let code = normalize_code_lookup(raw_code);
            match req.method.as_str() {
                "POST" => Some(handle_submit_answer(&req, &code, state, config)),
                "GET" => handle_poll_answers(&req, &code, client_ip, stream, state, config).await,
                _ => Some(method_not_allowed("GET, POST")),
            }
        }
        _ => Some(HttpResponse::error(
            404,
            "Not Found",
            "not_found",
            "unknown relay endpoint",
        )),
    }
}

fn handle_create_session(
    req: HttpRequest,
    state: &Arc<Mutex<RelayState>>,
    config: &RelayServerConfig,
) -> HttpResponse {
    if req.body.len() > config.max_payload_bytes {
        return HttpResponse::error(
            413,
            "Payload Too Large",
            "payload_too_large",
            "invite payload exceeded size limit",
        );
    }

    let parsed: CreateSessionRequest = match serde_json::from_slice(&req.body) {
        Ok(val) => val,
        Err(err) => {
            return HttpResponse::error(
                400,
                "Bad Request",
                "invalid_json",
                format!("malformed JSON request body: {err}"),
            );
        }
    };

    let canonical_invite = match validate_compact_invite(&parsed.invite) {
        Ok(inv) => inv,
        Err(err) => {
            return HttpResponse::error(
                400,
                "Bad Request",
                "invalid_invite",
                format!("invalid JC1 invite payload: {err}"),
            );
        }
    };

    let token = match generate_secret_token() {
        Ok(t) => t,
        Err(err) => {
            return HttpResponse::error(
                500,
                "Internal Server Error",
                "csprng_error",
                err.to_string(),
            );
        }
    };
    let host_secret = match generate_secret_token() {
        Ok(s) => s,
        Err(err) => {
            return HttpResponse::error(
                500,
                "Internal Server Error",
                "csprng_error",
                err.to_string(),
            );
        }
    };

    let now = Instant::now();
    let expires_at = now + config.session_ttl;
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    guard.prune_expired_sessions(now);

    if guard.sessions.len() >= config.max_sessions {
        return HttpResponse::error(
            503,
            "Service Unavailable",
            "capacity_exceeded",
            "relay active session capacity reached",
        )
        .with_header("Retry-After", "5");
    }

    let mut chosen_code = None;
    for _ in 0..32 {
        match generate_session_code() {
            Ok(candidate) => {
                if !guard.sessions.contains_key(candidate.as_str()) {
                    chosen_code = Some(candidate.into_inner());
                    break;
                }
            }
            Err(err) => {
                return HttpResponse::error(
                    500,
                    "Internal Server Error",
                    "csprng_error",
                    err.to_string(),
                );
            }
        }
    }

    let Some(code) = chosen_code else {
        return HttpResponse::error(
            503,
            "Service Unavailable",
            "code_allocation_failed",
            "unable to allocate unique session code",
        );
    };

    guard.sessions.insert(
        code.clone(),
        SessionEntry {
            invite: canonical_invite,
            token: token.clone(),
            host_secret: host_secret.clone(),
            answers: VecDeque::new(),
            expires_at,
            notify: Arc::new(Notify::new()),
        },
    );

    HttpResponse::json(
        201,
        "Created",
        &CreateSessionResponse {
            code,
            token,
            host_secret,
            expires_in_secs: config.session_ttl.as_secs(),
        },
    )
}

fn handle_get_session(
    req: &HttpRequest,
    code: &str,
    state: &Arc<Mutex<RelayState>>,
) -> HttpResponse {
    let now = Instant::now();
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());

    match lookup_live_session(&mut guard, code, now) {
        SessionLookup::Missing => {
            HttpResponse::error(404, "Not Found", "session_not_found", "session not found")
        }
        SessionLookup::Expired => {
            HttpResponse::error(410, "Gone", "session_expired", "session expired")
        }
        SessionLookup::Active(session) => {
            let Some(provided) = req.header(HEADER_TOKEN) else {
                return HttpResponse::error(
                    401,
                    "Unauthorized",
                    "missing_token",
                    "missing X-JamConnect-Token header",
                );
            };
            if !constant_time_eq(&session.token, provided) {
                return HttpResponse::error(
                    403,
                    "Forbidden",
                    "invalid_token",
                    "invalid session token",
                );
            }
            HttpResponse::json(
                200,
                "OK",
                &GetSessionResponse {
                    invite: session.invite.clone(),
                },
            )
        }
    }
}

fn handle_submit_answer(
    req: &HttpRequest,
    code: &str,
    state: &Arc<Mutex<RelayState>>,
    config: &RelayServerConfig,
) -> HttpResponse {
    if req.body.len() > config.max_payload_bytes {
        return HttpResponse::error(
            413,
            "Payload Too Large",
            "payload_too_large",
            "answer payload exceeded size limit",
        );
    }

    // Brief lock: verify session exists/is live and authenticate token before CPU-heavy decoding.
    {
        let now = Instant::now();
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        match lookup_live_session(&mut guard, code, now) {
            SessionLookup::Missing => {
                return HttpResponse::error(
                    404,
                    "Not Found",
                    "session_not_found",
                    "session not found",
                );
            }
            SessionLookup::Expired => {
                return HttpResponse::error(410, "Gone", "session_expired", "session expired");
            }
            SessionLookup::Active(session) => {
                let Some(provided) = req.header(HEADER_TOKEN) else {
                    return HttpResponse::error(
                        401,
                        "Unauthorized",
                        "missing_token",
                        "missing X-JamConnect-Token header",
                    );
                };
                if !constant_time_eq(&session.token, provided) {
                    return HttpResponse::error(
                        403,
                        "Forbidden",
                        "invalid_token",
                        "invalid session token",
                    );
                }
            }
        }
    }

    // Decode JSON and validate compact JA1 answer payload without holding RelayState mutex.
    let parsed: SubmitAnswerRequest = match serde_json::from_slice(&req.body) {
        Ok(val) => val,
        Err(err) => {
            return HttpResponse::error(
                400,
                "Bad Request",
                "invalid_json",
                format!("malformed JSON request body: {err}"),
            );
        }
    };

    let canonical_answer = match validate_compact_answer(&parsed.answer) {
        Ok(ans) => ans,
        Err(err) => {
            return HttpResponse::error(
                400,
                "Bad Request",
                "invalid_answer",
                format!("invalid JA1 answer payload: {err}"),
            );
        }
    };

    // Brief lock: re-verify session is still live and enqueue the validated answer.
    let notify = {
        let now = Instant::now();
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        match lookup_live_session(&mut guard, code, now) {
            SessionLookup::Missing => {
                return HttpResponse::error(
                    404,
                    "Not Found",
                    "session_not_found",
                    "session not found",
                );
            }
            SessionLookup::Expired => {
                return HttpResponse::error(410, "Gone", "session_expired", "session expired");
            }
            SessionLookup::Active(session) => {
                let Some(provided) = req.header(HEADER_TOKEN) else {
                    return HttpResponse::error(
                        401,
                        "Unauthorized",
                        "missing_token",
                        "missing X-JamConnect-Token header",
                    );
                };
                if !constant_time_eq(&session.token, provided) {
                    return HttpResponse::error(
                        403,
                        "Forbidden",
                        "invalid_token",
                        "invalid session token",
                    );
                }
                if session.answers.len() >= config.max_answers_per_session {
                    return HttpResponse::error(
                        429,
                        "Too Many Requests",
                        "answer_queue_full",
                        "session answer queue is full",
                    )
                    .with_header("Retry-After", "1");
                }
                session.answers.push_back(canonical_answer);
                session.notify.clone()
            }
        }
    };

    notify.notify_waiters();

    HttpResponse::json(
        202,
        "Accepted",
        &SubmitAnswerResponse {
            status: "queued".to_string(),
        },
    )
}

async fn handle_poll_answers(
    req: &HttpRequest,
    code: &str,
    client_ip: IpAddr,
    stream: &mut TcpStream,
    state: &Arc<Mutex<RelayState>>,
    config: &RelayServerConfig,
) -> Option<HttpResponse> {
    let wait_duration = match req.query_param("wait_ms") {
        Some(raw) if !raw.is_empty() => match raw.parse::<u64>() {
            Ok(ms) => Duration::from_millis(ms).min(config.max_poll_wait),
            Err(_) => {
                return Some(HttpResponse::error(
                    400,
                    "Bad Request",
                    "invalid_wait_ms",
                    "wait_ms query parameter must be an unsigned integer",
                ));
            }
        },
        _ => Duration::ZERO,
    };

    let (notify, deadline, _poll_guard) = {
        let now = Instant::now();
        let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
        let (notify, deadline) = match lookup_live_session(&mut guard, code, now) {
            SessionLookup::Missing => {
                return Some(HttpResponse::error(
                    404,
                    "Not Found",
                    "session_not_found",
                    "session not found",
                ));
            }
            SessionLookup::Expired => {
                return Some(HttpResponse::error(
                    410,
                    "Gone",
                    "session_expired",
                    "session expired",
                ));
            }
            SessionLookup::Active(session) => {
                let Some(provided) = req.header(HEADER_HOST_SECRET) else {
                    return Some(HttpResponse::error(
                        401,
                        "Unauthorized",
                        "missing_host_secret",
                        "missing X-JamConnect-Host-Secret header",
                    ));
                };
                if !constant_time_eq(&session.host_secret, provided) {
                    return Some(HttpResponse::error(
                        403,
                        "Forbidden",
                        "invalid_host_secret",
                        "invalid host secret",
                    ));
                }

                if !session.answers.is_empty() {
                    let drained: Vec<String> = session.answers.drain(..).collect();
                    return Some(HttpResponse::json(
                        200,
                        "OK",
                        &PollAnswersResponse { answers: drained },
                    ));
                }

                if wait_duration.is_zero() {
                    return Some(HttpResponse::json(
                        200,
                        "OK",
                        &PollAnswersResponse {
                            answers: Vec::new(),
                        },
                    ));
                }

                let deadline = session.expires_at.min(now + wait_duration);
                (session.notify.clone(), deadline)
            }
        };

        if !guard.try_acquire_long_poll(
            client_ip,
            code,
            config.max_long_polls_per_ip,
            config.max_long_polls_per_session,
        ) {
            return Some(
                HttpResponse::error(
                    429,
                    "Too Many Requests",
                    "too_many_long_polls",
                    "concurrent long-poll limit reached",
                )
                .with_header("Retry-After", "1"),
            );
        }

        let poll_guard = LongPollGuard {
            state: state.clone(),
            ip: client_ip,
            code: code.to_string(),
        };
        (notify, deadline, poll_guard)
    };

    let mut eof_buf = [0u8; 1];
    loop {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        {
            let now = Instant::now();
            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
            match lookup_live_session(&mut guard, code, now) {
                SessionLookup::Missing => {
                    return Some(HttpResponse::error(
                        404,
                        "Not Found",
                        "session_not_found",
                        "session closed",
                    ));
                }
                SessionLookup::Expired => {
                    return Some(HttpResponse::error(
                        410,
                        "Gone",
                        "session_expired",
                        "session expired",
                    ));
                }
                SessionLookup::Active(session) => {
                    if !session.answers.is_empty() {
                        let drained: Vec<String> = session.answers.drain(..).collect();
                        return Some(HttpResponse::json(
                            200,
                            "OK",
                            &PollAnswersResponse { answers: drained },
                        ));
                    }
                }
            }
        }

        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }

        tokio::select! {
            _ = &mut notified => {}
            _ = tokio::time::sleep(remaining) => break,
            // Abort immediately on client EOF, reset, or unexpected extra bytes so
            // `_poll_guard` drops right away instead of holding the slot until wait_ms.
            _ = stream.read(&mut eof_buf) => return None,
        }
    }

    let now = Instant::now();
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    Some(match lookup_live_session(&mut guard, code, now) {
        SessionLookup::Missing => {
            HttpResponse::error(404, "Not Found", "session_not_found", "session closed")
        }
        SessionLookup::Expired => {
            HttpResponse::error(410, "Gone", "session_expired", "session expired")
        }
        SessionLookup::Active(session) => {
            let drained: Vec<String> = session.answers.drain(..).collect();
            HttpResponse::json(200, "OK", &PollAnswersResponse { answers: drained })
        }
    })
}

fn handle_delete_session(
    req: &HttpRequest,
    code: &str,
    state: &Arc<Mutex<RelayState>>,
) -> HttpResponse {
    let now = Instant::now();
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());

    match lookup_live_session(&mut guard, code, now) {
        SessionLookup::Missing => {
            HttpResponse::error(404, "Not Found", "session_not_found", "session not found")
        }
        SessionLookup::Expired => {
            HttpResponse::error(410, "Gone", "session_expired", "session expired")
        }
        SessionLookup::Active(session) => {
            let Some(provided) = req.header(HEADER_HOST_SECRET) else {
                return HttpResponse::error(
                    401,
                    "Unauthorized",
                    "missing_host_secret",
                    "missing X-JamConnect-Host-Secret header",
                );
            };
            if !constant_time_eq(&session.host_secret, provided) {
                return HttpResponse::error(
                    403,
                    "Forbidden",
                    "invalid_host_secret",
                    "invalid host secret",
                );
            }
            if let Some(removed) = guard.sessions.remove(code) {
                removed.notify.notify_waiters();
            }
            HttpResponse::json(200, "OK", &DeleteSessionResponse { deleted: true })
        }
    }
}

enum SessionLookup<'a> {
    Missing,
    Expired,
    Active(&'a mut SessionEntry),
}

fn lookup_live_session<'a>(
    state: &'a mut RelayState,
    code: &str,
    now: Instant,
) -> SessionLookup<'a> {
    let is_expired = match state.sessions.get(code) {
        None => return SessionLookup::Missing,
        Some(entry) => now >= entry.expires_at,
    };
    if is_expired {
        if let Some(removed) = state.sessions.remove(code) {
            removed.notify.notify_waiters();
        }
        return SessionLookup::Expired;
    }
    match state.sessions.get_mut(code) {
        Some(entry) => SessionLookup::Active(entry),
        None => SessionLookup::Missing,
    }
}

fn normalize_code_lookup(raw: &str) -> String {
    raw.trim().to_ascii_uppercase()
}

fn resolve_allowed_origin<'a>(allowed_origins: &'a [String], origin: &str) -> Option<&'a str> {
    let normalized = origin.trim().trim_end_matches('/');
    if normalized.is_empty() {
        return None;
    }
    allowed_origins
        .iter()
        .find(|allowed| {
            allowed
                .trim()
                .trim_end_matches('/')
                .eq_ignore_ascii_case(normalized)
        })
        .map(String::as_str)
}

fn extract_client_ip(
    peer_addr: SocketAddr,
    req: &HttpRequest,
    trust_forwarded_for: bool,
    trusted_proxy_hops: usize,
) -> IpAddr {
    let ip = if trust_forwarded_for {
        // Walk all X-Forwarded-For header values from right to left so client-injected
        // left-most entries cannot spoof rate-limit buckets behind a reverse proxy.
        let hops = trusted_proxy_hops.max(1);
        let mut entries = req
            .headers
            .iter()
            .filter(|(k, _)| k == "x-forwarded-for")
            .flat_map(|(_, val)| val.split(','))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .rev();
        entries
            .nth(hops - 1)
            .and_then(|entry| entry.parse::<IpAddr>().ok())
            .unwrap_or_else(|| peer_addr.ip())
    } else {
        peer_addr.ip()
    };

    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        IpAddr::V4(_) => ip,
    }
}

fn method_not_allowed(allowed: &str) -> HttpResponse {
    HttpResponse::error(
        405,
        "Method Not Allowed",
        "method_not_allowed",
        format!("method not allowed; allowed: {allowed}"),
    )
    .with_header("Allow", allowed)
}

fn find_double_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

async fn write_http_response(
    stream: &mut TcpStream,
    response: HttpResponse,
    origin_header: &OriginHeader,
    config: &RelayServerConfig,
) -> Result<(), std::io::Error> {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\n\
         Connection: close\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n",
        response.status,
        response.reason,
        response.body.len(),
    );
    if matches!(origin_header, OriginHeader::Multiple) {
        head.push_str("Vary: Origin\r\n");
    } else if config.allowed_origins.is_empty() {
        head.push_str(
            "Access-Control-Allow-Origin: *\r\n\
             Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n\
             Access-Control-Allow-Headers: Content-Type, X-JamConnect-Token, X-JamConnect-Host-Secret\r\n",
        );
    } else {
        head.push_str("Vary: Origin\r\n");
        if let OriginHeader::Single(origin) = origin_header
            && let Some(allowed) = resolve_allowed_origin(&config.allowed_origins, origin)
        {
            head.push_str("Access-Control-Allow-Origin: ");
            head.push_str(allowed);
            head.push_str(
                "\r\n\
                 Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n\
                 Access-Control-Allow-Headers: Content-Type, X-JamConnect-Token, X-JamConnect-Host-Secret\r\n",
            );
        }
    }
    if !response.body.is_empty() {
        head.push_str("Content-Type: application/json; charset=utf-8\r\n");
    }
    for (name, value) in &response.extra_headers {
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");

    stream.write_all(head.as_bytes()).await?;
    if !response.body.is_empty() {
        stream.write_all(&response.body).await?;
    }
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    fn make_req(headers: Vec<(&str, &str)>) -> HttpRequest {
        HttpRequest {
            method: "GET".to_string(),
            path: "/v1/sessions".to_string(),
            query: None,
            headers: headers
                .into_iter()
                .map(|(k, v)| (k.to_ascii_lowercase(), v.to_string()))
                .collect(),
            body: Vec::new(),
        }
    }

    #[test]
    fn header_validation_helpers_reject_whitespace_and_control_chars() {
        assert!("X-JamConnect-Token".bytes().all(is_http_token_char));
        assert!(!"X-Bad Name".bytes().all(is_http_token_char));
        assert!(!"X-Bad\t".bytes().all(is_http_token_char));
        assert!(!"X-Bad:".bytes().all(is_http_token_char));
        assert!(is_valid_header_value("normal value\twith tab"));
        assert!(!is_valid_header_value("bad\rvalue"));
        assert!(!is_valid_header_value("bad\nvalue"));
        assert!(!is_valid_header_value("bad\0value"));
        assert!(!is_valid_header_value("bad\x7fvalue"));
    }

    #[test]
    fn extract_client_ip_uses_right_most_trusted_hop_and_falls_back_safely() {
        let peer = SocketAddr::from((Ipv4Addr::new(10, 0, 0, 1), 40000));

        // Untrusted ignores X-Forwarded-For completely.
        let req = make_req(vec![("x-forwarded-for", "1.2.3.4, 203.0.113.5")]);
        assert_eq!(extract_client_ip(peer, &req, false, 1), peer.ip());

        // Trusted with 1 hop takes right-most IP, ignoring spoofed left-most entry.
        assert_eq!(
            extract_client_ip(peer, &req, true, 1),
            IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5))
        );

        // Multiple X-Forwarded-For header lines still pick the right-most appended hop.
        let multi = make_req(vec![
            ("x-forwarded-for", "1.2.3.4"),
            ("x-forwarded-for", "203.0.113.9"),
        ]);
        assert_eq!(
            extract_client_ip(peer, &multi, true, 1),
            IpAddr::V4(Ipv4Addr::new(203, 0, 113, 9))
        );

        // 2 trusted proxy hops skips the nearest proxy IP and picks the client IP.
        let two_hops = make_req(vec![(
            "x-forwarded-for",
            "1.2.3.4, 203.0.113.7, 198.51.100.2",
        )]);
        assert_eq!(
            extract_client_ip(peer, &two_hops, true, 2),
            IpAddr::V4(Ipv4Addr::new(203, 0, 113, 7))
        );

        // Unparseable right-most entry falls back to peer socket IP rather than left-most spoof.
        let poisoned = make_req(vec![("x-forwarded-for", "1.2.3.4, not-an-ip")]);
        assert_eq!(extract_client_ip(peer, &poisoned, true, 1), peer.ip());

        // IPv4-mapped IPv6 peer address normalizes to IPv4.
        let mapped_peer =
            SocketAddr::from((Ipv6Addr::new(0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001), 1234));
        assert_eq!(
            extract_client_ip(mapped_peer, &make_req(vec![]), true, 1),
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))
        );
    }

    #[test]
    fn rate_limit_eviction_preserves_heavy_offender_over_single_hit_entries() {
        let mut state = RelayState::default();
        let now = Instant::now();
        let abuser = IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99));
        let mut abuser_stamps = VecDeque::new();
        for _ in 0..10 {
            abuser_stamps.push_back(now);
        }
        state.rate_limits.insert(abuser, abuser_stamps);

        for i in 1..=5_u8 {
            let ip = IpAddr::V4(Ipv4Addr::new(192, 0, 2, i));
            let mut stamps = VecDeque::new();
            stamps.push_back(now);
            state.rate_limits.insert(ip, stamps);
        }

        state.evict_excess_rate_limits(3);
        assert_eq!(state.rate_limits.len(), 3);
        assert!(state.rate_limits.contains_key(&abuser));
    }

    #[test]
    fn resolve_allowed_origin_matches_case_insensitively_and_rejects_unlisted() {
        let allow = vec!["https://jam.example.com".to_string()];
        assert_eq!(
            resolve_allowed_origin(&allow, "https://jam.example.com"),
            Some("https://jam.example.com")
        );
        assert_eq!(
            resolve_allowed_origin(&allow, "HTTPS://JAM.EXAMPLE.COM/"),
            Some("https://jam.example.com")
        );
        assert_eq!(
            resolve_allowed_origin(&allow, "https://evil.example.com"),
            None
        );
        assert_eq!(resolve_allowed_origin(&allow, "   "), None);
    }

    #[test]
    fn long_poll_guard_enforces_caps_and_cleans_up_on_drop() {
        let state = Arc::new(Mutex::new(RelayState::default()));
        let ip = IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1));
        {
            let mut g = state.lock().expect("lock");
            assert!(g.try_acquire_long_poll(ip, "ABCDEF", 2, 1));
            assert!(!g.try_acquire_long_poll(ip, "ABCDEF", 2, 1)); // per-session cap
            assert!(g.try_acquire_long_poll(ip, "XYZ234", 2, 1));
            assert!(!g.try_acquire_long_poll(ip, "QRS567", 2, 1)); // per-IP cap
        }
        let guard_1 = LongPollGuard {
            state: state.clone(),
            ip,
            code: "ABCDEF".to_string(),
        };
        let guard_2 = LongPollGuard {
            state: state.clone(),
            ip,
            code: "XYZ234".to_string(),
        };
        drop(guard_1);
        drop(guard_2);

        let g = state.lock().expect("lock");
        assert!(g.active_long_polls_by_ip.is_empty());
        assert!(g.active_long_polls_by_session.is_empty());
    }
}
