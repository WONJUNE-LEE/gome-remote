//! The agent's HTTP interface for the gateway (spec D2, D5, D7): `GET /v1/status`,
//! `POST /v1/sessions` and the files to paste, `PUT`, `POST` and `DELETE /v1/files/<batch>`.
//! `route` holds every decision and is tested without a socket; `serve` only moves bytes. Any device of the tailnet can connect, so the caller's address is
//! checked before a byte is read, and nothing a caller does can end the listening.
use crate::auth::{Backoff, Guard, Reject, RequestMeta};
use crate::files::{self, Store};
use crate::log_limit::LogLimiter;
use crate::size::{self, Size};
use crate::status::{Gate, Status};
use serde_json::{json, Value};
use std::convert::Infallible;
use std::io::{Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const MAX_BODY: u64 = 64 * 1024;
/// Requests handled at once. Each waits on its own thread, so a slowed-down failed
/// login never delays a request that authenticates; beyond this the agent hangs up.
pub const MAX_IN_FLIGHT: usize = 16;
/// Callers that are not the gateway and are being told so. Apart from the gateway's slots, so
/// they cannot take those; beyond this they are hung up on.
const MAX_STRANGERS: usize = 4;
const MAX_HEAD: usize = 8 * 1024;
/// How long a request may take to arrive, and an answer to leave.
const TRANSFER_LIMIT: Duration = Duration::from_secs(5);
/// How long a frame of a file may take to arrive.
const FRAME_LIMIT: Duration = Duration::from_secs(30);
/// How long a caller that was answered may take to hang up.
const HANG_UP_LIMIT: Duration = Duration::from_secs(1);
/// The pause after a connection could not be accepted (no file descriptor left, for example).
const ACCEPT_PAUSE: Duration = Duration::from_millis(100);

pub struct SessionRequest {
    pub size: Size,
    pub sdp: String,
}

#[derive(Debug)]
pub enum SessionFailure {
    Gate(Gate),
    /// The offer could not be used (400).
    BadOffer(String),
    /// Anything else (500). The text goes to the log, never to the caller.
    Internal(String),
}

/// A socket that fails is the agent's trouble, not the offer's.
impl From<std::io::Error> for SessionFailure {
    fn from(e: std::io::Error) -> Self {
        SessionFailure::Internal(e.to_string())
    }
}

pub trait Backend: Send + Sync {
    fn status(&self) -> Status;
    fn start_session(&self, request: SessionRequest) -> Result<String, SessionFailure>;
    /// Makes these files the pasteboard's contents; false when the system did not take them.
    fn copy_files(&self, files: &[PathBuf]) -> bool;
}

pub struct Head<'a> {
    pub method: &'a str,
    /// Path without a query string.
    pub path: &'a str,
    pub peer: IpAddr,
    pub host: Option<&'a str>,
    pub origin: Option<&'a str>,
    pub authorization: Option<&'a str>,
    pub content_type: Option<&'a str>,
    pub content_length: Option<u64>,
}

#[derive(Debug, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: String,
    /// How long to wait before answering (failed authentication only).
    pub delay: Duration,
}
impl Reply {
    fn json(status: u16, value: Value) -> Reply {
        Reply { status, body: value.to_string(), delay: Duration::ZERO }
    }
    fn error(status: u16, message: &str) -> Reply {
        Reply::json(status, json!({ "error": message }))
    }
}

/// Locks a mutex that guards plain counters: a thread that panicked while holding it left
/// them in a usable state, so the next request takes the lock instead of panicking too.
fn relock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub struct Router {
    guard: Guard,
    backend: Arc<dyn Backend>,
    files: Store,
    backoff: Mutex<Backoff>,
    refusal_log: Mutex<LogLimiter>,
}

impl Router {
    pub fn new(guard: Guard, backend: Arc<dyn Backend>, files: Store) -> Self {
        Router {
            guard,
            backend,
            files,
            backoff: Mutex::new(Backoff::default()),
            refusal_log: Mutex::new(LogLimiter::default()),
        }
    }

    pub fn route(&self, head: &Head, body: &mut dyn Read) -> Reply {
        let meta =
            RequestMeta { peer: head.peer, host: head.host, origin: head.origin, authorization: head.authorization };
        match self.guard.check(&meta) {
            Ok(()) => relock(&self.backoff).succeeded(),
            Err(Reject::Forbidden(why)) => {
                self.log_refusal(why);
                return Reply::error(403, "forbidden");
            }
            Err(Reject::Unauthorized) => {
                self.log_refusal("token");
                let delay = relock(&self.backoff).failed();
                return Reply { delay, ..Reply::error(401, "unauthorized") };
            }
        }
        if let Some(batch) = head.path.strip_prefix("/v1/files/").filter(|name| files::is_batch(name)) {
            return self.files(head, batch, body);
        }
        match (head.method, head.path) {
            ("GET", "/v1/status") => {
                Reply { status: 200, body: self.backend.status().to_json(), delay: Duration::ZERO }
            }
            ("POST", "/v1/sessions") => self.create_session(head, body),
            (_, "/v1/status") | (_, "/v1/sessions") => Reply::error(405, "method not allowed"),
            _ => Reply::error(404, "not found"),
        }
    }

    /// Refusals come from callers nobody vouches for, so they must not be able to fill the
    /// log (and with the size cap, push earlier lines out of it): one line per second.
    fn log_refusal(&self, why: &str) {
        // The lock is let go before anything is printed: a slow stderr must not hold up the
        // other requests' refusals.
        let line = relock(&self.refusal_log).line(Instant::now(), &format!("[http] refused ({why})"));
        if let Some(line) = line {
            crate::log!("{line}");
        }
    }

    /// One step of a paste: a frame of it, its end (the files become the pasteboard), or its
    /// cancellation. File names stay out of the log.
    fn files(&self, head: &Head, batch: &str, body: &mut dyn Read) -> Reply {
        let done = match head.method {
            "PUT" => match whole(head, body, files::MAX_FRAME) {
                Ok(frame) => self.files.put(batch, &frame),
                Err(refusal) => return refusal,
            },
            "POST" => self.files.entries(batch).and_then(|entries| {
                if !self.backend.copy_files(&entries) {
                    return Err(std::io::Error::other("the pasteboard refused the files"));
                }
                self.files.tidy(batch);
                Ok(())
            }),
            "DELETE" => self.files.remove(batch),
            _ => return Reply::error(405, "method not allowed"),
        };
        match done {
            Ok(()) => Reply::json(200, json!({ "ok": true })),
            Err(e) => {
                crate::log!("[files] {} failed: {e}", head.method);
                let full = e.kind() == std::io::ErrorKind::StorageFull;
                Reply::error(if full { 507 } else { 500 }, "files failed")
            }
        }
    }

    fn create_session(&self, head: &Head, body: &mut dyn Read) -> Reply {
        if !head.content_type.map(|t| t.starts_with("application/json")).unwrap_or(false) {
            return Reply::error(415, "json required");
        }
        let bytes = match whole(head, body, MAX_BODY) {
            Ok(bytes) => bytes,
            Err(refusal) => return refusal,
        };
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            return Reply::error(400, "invalid json");
        };
        let request = (|| {
            let width = value.get("width")?.as_i64()?;
            let height = value.get("height")?.as_i64()?;
            let sdp = value.get("sdp")?.as_str().filter(|s| s.starts_with("v=0"))?;
            Some(SessionRequest { size: size::parse_requested(width, height)?, sdp: sdp.to_string() })
        })();
        let Some(request) = request else {
            return Reply::error(400, "width, height and sdp are required");
        };
        match self.backend.start_session(request) {
            Ok(sdp) => Reply::json(200, json!({ "sdp": sdp })),
            Err(SessionFailure::Gate(gate)) => {
                Reply::json(gate.http_status(), json!({ "error": gate.code(), "code": gate.code() }))
            }
            Err(SessionFailure::BadOffer(why)) => {
                crate::log!("[http] bad offer: {why}");
                Reply::error(400, "offer rejected")
            }
            Err(SessionFailure::Internal(why)) => {
                crate::log!("[http] session failed: {why}");
                Reply::error(500, "session failed")
            }
        }
    }
}

/// The request's body, or the refusal of one that is too long or cut off.
fn whole(head: &Head, body: &mut dyn Read, limit: u64) -> Result<Vec<u8>, Reply> {
    let Some(length) = head.content_length else {
        return Err(Reply::error(411, "content-length required"));
    };
    if length > limit {
        return Err(Reply::error(413, "body too large"));
    }
    let mut bytes = Vec::with_capacity(length as usize);
    if body.take(length).read_to_end(&mut bytes).is_err() || bytes.len() as u64 != length {
        return Err(Reply::error(400, "body incomplete"));
    }
    Ok(bytes)
}

/// The count of requests being handled. A slot is returned when its guard is dropped,
/// including when the handler panics: a leaked slot would, after `MAX_IN_FLIGHT` panics,
/// make the (still running, so never restarted) agent hang up on every request.
#[derive(Clone, Default)]
pub struct Slots(Arc<AtomicUsize>);
pub struct Slot(Arc<AtomicUsize>);
impl Slots {
    pub fn try_acquire(&self, limit: usize) -> Option<Slot> {
        if self.0.fetch_add(1, SeqCst) >= limit {
            self.0.fetch_sub(1, SeqCst);
            return None;
        }
        Some(Slot(self.0.clone()))
    }
    pub fn in_flight(&self) -> usize {
        self.0.load(SeqCst)
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, SeqCst);
    }
}

/// Serves until the process ends; only a failure to bind comes back. One thread per request,
/// at most `MAX_IN_FLIGHT`.
pub fn serve(bind: SocketAddr, router: Arc<Router>) -> anyhow::Result<Infallible> {
    let listener = TcpListener::bind(bind).map_err(|e| anyhow::anyhow!("cannot bind {bind}: {e}"))?;
    crate::log!("[http] listening on {bind}");
    accept_all(&listener, &router)
}

fn accept_all(listener: &TcpListener, router: &Arc<Router>) -> ! {
    let (gateway, strangers) = (Slots::default(), Slots::default());
    let mut trouble = LogLimiter::default();
    let mut log = |e: std::io::Error| {
        if let Some(line) = trouble.line(Instant::now(), &format!("[http] connection not served: {e}")) {
            crate::log!("{line}");
        }
    };
    loop {
        let (stream, peer) = match listener.accept() {
            Ok((stream, address)) => (stream, address.ip()),
            Err(e) => {
                log(e);
                std::thread::sleep(ACCEPT_PAUSE);
                continue;
            }
        };
        let slot = if router.guard.is_gateway(peer) {
            gateway.try_acquire(MAX_IN_FLIGHT)
        } else {
            strangers.try_acquire(MAX_STRANGERS)
        };
        let Some(slot) = slot else { continue }; // hangs up
        let router = router.clone();
        let started = std::thread::Builder::new().spawn(move || {
            let _slot = slot;
            let reply = answer(&router, &stream, peer, TRANSFER_LIMIT);
            std::thread::sleep(reply.delay);
            let _ = send(&stream, &reply); // a caller that is gone needs no answer
        });
        if let Err(e) = started {
            log(e);
        }
    }
}

/// Reads from a socket until a moment, however slowly the bytes come.
struct Until<'a>(&'a TcpStream, Instant);
impl Read for Until<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let left = self.1.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.0.set_read_timeout(Some(left))?;
        self.0.read(buf)
    }
}

/// The answer to a connection's one request, which has `limit` to arrive.
fn answer(router: &Router, stream: &TcpStream, peer: IpAddr, limit: Duration) -> Reply {
    if !router.guard.is_gateway(peer) {
        router.log_refusal("source");
        return Reply::error(403, "forbidden");
    }
    let mut incoming = Until(stream, Instant::now() + limit);
    let mut bytes = Vec::new();
    while bytes.len() < MAX_HEAD {
        let mut chunk = [0; 1024];
        match incoming.read(&mut chunk) {
            Ok(n) if n > 0 => bytes.extend_from_slice(&chunk[..n]),
            _ => return Reply::error(408, "request incomplete"),
        }
        let mut headers = [httparse::EMPTY_HEADER; 32];
        let mut request = httparse::Request::new(&mut headers);
        match request.parse(&bytes) {
            Ok(httparse::Status::Complete(length)) => {
                let head = head(&request, peer);
                if head.path.starts_with("/v1/files/") {
                    incoming.1 = Instant::now() + FRAME_LIMIT;
                }
                return router.route(&head, &mut bytes[length..].chain(incoming));
            }
            Ok(httparse::Status::Partial) => {}
            Err(_) => return Reply::error(400, "bad request"),
        }
    }
    Reply::error(431, "head too large")
}

fn head<'a>(request: &httparse::Request<'_, 'a>, peer: IpAddr) -> Head<'a> {
    let header = |name: &str| {
        let found = request.headers.iter().find(|h| h.name.eq_ignore_ascii_case(name))?;
        // A value that is not text still counts as present.
        Some(std::str::from_utf8(found.value).unwrap_or("\u{fffd}"))
    };
    Head {
        method: request.method.unwrap_or_default(),
        path: request.path.unwrap_or_default().split('?').next().unwrap_or_default(),
        peer,
        host: header("Host"),
        origin: header("Origin"),
        authorization: header("Authorization"),
        content_type: header("Content-Type"),
        content_length: header("Content-Length").and_then(|n| n.parse().ok()),
    }
}

fn send(stream: &TcpStream, reply: &Reply) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {} \r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        reply.status,
        reply.body.len()
    );
    stream.set_write_timeout(Some(TRANSFER_LIMIT))?;
    let mut out = stream;
    out.write_all((head + &reply.body).as_bytes())?;
    // A socket closed with bytes unread resets the connection, and the answer can go with it:
    // read on until the caller has hung up.
    stream.shutdown(Shutdown::Write)?;
    std::io::copy(&mut Until(stream, Instant::now() + HANG_UP_LIMIT), &mut std::io::sink())?;
    Ok(())
}

// ---- tests ----

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{Accessibility, DisplayState, Screen};
    use std::sync::atomic::AtomicBool;

    const TOKEN: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";

    struct Fake {
        gate: Mutex<Option<Gate>>,
        started: AtomicBool,
        last_size: Mutex<Option<Size>>,
        copied: Mutex<Vec<PathBuf>>,
    }
    impl Backend for Fake {
        fn status(&self) -> Status {
            Status {
                screen: Screen::Granted,
                accessibility: Accessibility::Granted,
                display: DisplayState::Ok,
                locked: false,
                last_capture_at: None,
                version: "0.1.0",
            }
        }
        fn start_session(&self, request: SessionRequest) -> Result<String, SessionFailure> {
            if let Some(gate) = *self.gate.lock().unwrap() {
                return Err(SessionFailure::Gate(gate));
            }
            self.started.store(true, SeqCst);
            *self.last_size.lock().unwrap() = Some(request.size);
            Ok("v=0\r\nanswer".to_string())
        }
        fn copy_files(&self, files: &[PathBuf]) -> bool {
            *self.copied.lock().unwrap() = files.to_vec();
            !files.is_empty()
        }
    }

    fn router() -> (Router, Arc<Fake>) {
        router_with(Store::new("/nonexistent".into()))
    }

    fn router_with(files: Store) -> (Router, Arc<Fake>) {
        let fake = Arc::new(Fake {
            gate: Mutex::new(None),
            started: AtomicBool::new(false),
            last_size: Mutex::new(None),
            copied: Mutex::default(),
        });
        let guard = Guard::new("100.64.0.20:18471".parse().unwrap(), "100.64.0.10".parse().unwrap(), TOKEN.into());
        (Router::new(guard, fake.clone(), files), fake)
    }

    fn head<'a>(method: &'a str, path: &'a str, auth: &'a str, length: Option<u64>) -> Head<'a> {
        Head {
            method,
            path,
            peer: "100.64.0.10".parse().unwrap(),
            host: Some("100.64.0.20:18471"),
            origin: None,
            authorization: Some(auth),
            content_type: Some("application/json"),
            content_length: length,
        }
    }
    const BEARER: &str = "Bearer abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
    const GOOD_BODY: &str = r#"{"width":2560,"height":1440,"sdp":"v=0\r\nm=video"}"#;

    fn post(r: &Router, body: &str) -> Reply {
        r.route(&head("POST", "/v1/sessions", BEARER, Some(body.len() as u64)), &mut body.as_bytes())
    }

    #[test]
    fn a_poisoned_backoff_or_refusal_log_does_not_take_the_request_path_down() {
        let (r, _) = router();
        let r = Arc::new(r);
        let victim = r.clone();
        let _ = std::thread::spawn(move || {
            let _backoff = victim.backoff.lock().unwrap();
            let _log = victim.refusal_log.lock().unwrap();
            panic!("a handler died holding both locks");
        })
        .join();
        assert!(r.backoff.is_poisoned() && r.refusal_log.is_poisoned());
        let bad = r.route(&head("GET", "/v1/status", "Bearer wrong", None), &mut std::io::empty());
        assert_eq!(bad.status, 401);
        let mut stranger = head("GET", "/v1/status", BEARER, None);
        stranger.peer = "100.64.0.99".parse().unwrap();
        assert_eq!(r.route(&stranger, &mut std::io::empty()).status, 403);
        let good = r.route(&head("GET", "/v1/status", BEARER, None), &mut std::io::empty());
        assert_eq!(good.status, 200, "a correct request is still served");
        assert_eq!(good.delay, Duration::ZERO);
    }

    #[test]
    fn status_needs_the_token_and_returns_the_enumerations() {
        let (r, _) = router();
        let reply = r.route(&head("GET", "/v1/status", BEARER, None), &mut std::io::empty());
        assert_eq!(reply.status, 200);
        let v: Value = serde_json::from_str(&reply.body).unwrap();
        assert_eq!(v["screen"], "granted");
        let denied = r.route(&head("GET", "/v1/status", "Bearer nope", None), &mut std::io::empty());
        assert_eq!(denied.status, 401);
    }

    #[test]
    fn a_session_request_reaches_the_backend_with_the_requested_size() {
        let (r, fake) = router();
        let reply = post(&r, GOOD_BODY);
        assert_eq!(reply.status, 200, "{}", reply.body);
        assert_eq!(serde_json::from_str::<Value>(&reply.body).unwrap()["sdp"], "v=0\r\nanswer");
        assert!(fake.started.load(SeqCst));
        assert_eq!(*fake.last_size.lock().unwrap(), Some(Size { w: 2560, h: 1440 }));
    }

    #[test]
    fn refusals_say_forbidden_without_delay_and_never_reach_the_backend() {
        let (r, fake) = router();
        let mut stranger = head("POST", "/v1/sessions", BEARER, Some(GOOD_BODY.len() as u64));
        stranger.peer = "100.64.0.99".parse().unwrap();
        let reply = r.route(&stranger, &mut GOOD_BODY.as_bytes());
        assert_eq!((reply.status, reply.delay), (403, Duration::ZERO));
        let mut browser = head("POST", "/v1/sessions", BEARER, Some(GOOD_BODY.len() as u64));
        browser.origin = Some("https://gateway.example.ts.net:8451");
        assert_eq!(r.route(&browser, &mut GOOD_BODY.as_bytes()).status, 403);
        let mut rebinding = head("POST", "/v1/sessions", BEARER, Some(GOOD_BODY.len() as u64));
        rebinding.host = Some("attacker.example:18471");
        assert_eq!(r.route(&rebinding, &mut GOOD_BODY.as_bytes()).status, 403);
        assert!(!fake.started.load(SeqCst));
    }

    #[test]
    fn wrong_tokens_are_slowed_down_and_a_good_request_resets_it() {
        let (r, _) = router();
        let bad = |r: &Router| r.route(&head("GET", "/v1/status", "Bearer nope", None), &mut std::io::empty());
        assert_eq!(bad(&r).delay, Duration::from_millis(100));
        assert_eq!(bad(&r).delay, Duration::from_millis(200));
        let ok = r.route(&head("GET", "/v1/status", BEARER, None), &mut std::io::empty());
        assert_eq!((ok.status, ok.delay), (200, Duration::ZERO), "the gateway itself is never delayed");
        assert_eq!(bad(&r).delay, Duration::from_millis(100));
    }

    #[test]
    fn body_rules_content_type_length_cap_json_and_fields() {
        let (r, _) = router();
        let mut no_type = head("POST", "/v1/sessions", BEARER, Some(2));
        no_type.content_type = Some("text/plain");
        assert_eq!(r.route(&no_type, &mut "{}".as_bytes()).status, 415);
        no_type.content_type = None;
        assert_eq!(r.route(&no_type, &mut "{}".as_bytes()).status, 415);
        let chunked = head("POST", "/v1/sessions", BEARER, None);
        assert_eq!(r.route(&chunked, &mut GOOD_BODY.as_bytes()).status, 411);
        let huge = head("POST", "/v1/sessions", BEARER, Some(MAX_BODY + 1));
        assert_eq!(r.route(&huge, &mut std::io::repeat(b'x')).status, 413);
        let at_cap = format!(r#"{{"width":2560,"height":1440,"sdp":"v=0{}"}}"#, "a".repeat(MAX_BODY as usize - 40));
        assert!(at_cap.len() as u64 <= MAX_BODY);
        assert_eq!(post(&r, &at_cap).status, 200, "a body exactly at the cap is accepted");
        assert_eq!(post(&r, "not json").status, 400);
        // A length that promises more than arrives.
        let short = head("POST", "/v1/sessions", BEARER, Some(500));
        assert_eq!(r.route(&short, &mut GOOD_BODY.as_bytes()).status, 400);
        for body in [
            r#"{"width":2560,"height":1440}"#,
            r#"{"width":2560,"sdp":"v=0"}"#,
            r#"{"width":2560,"height":1440,"sdp":"hello"}"#,
            r#"{"width":2560,"height":1440,"sdp":5}"#,
            r#"{"width":100,"height":1440,"sdp":"v=0"}"#,
            r#"{"width":"2560","height":1440,"sdp":"v=0"}"#,
            r#"[]"#,
        ] {
            assert_eq!(post(&r, body).status, 400, "{body}");
        }
    }

    #[test]
    fn state_refusals_carry_their_codes() {
        let (r, fake) = router();
        *fake.gate.lock().unwrap() = Some(Gate::Permission);
        let reply = post(&r, GOOD_BODY);
        assert_eq!(reply.status, 403);
        assert_eq!(serde_json::from_str::<Value>(&reply.body).unwrap()["code"], "permission");
    }

    #[test]
    fn a_batch_of_files_becomes_the_pasteboard_or_goes_away() {
        use crate::files::tests::{frame, Temp, BATCH};
        let dir = Temp::new("http");
        let (r, fake) = router_with(Store::new(dir.0.clone()));
        let path = format!("/v1/files/{BATCH}");
        let ask = |method: &str, body: &[u8]| {
            r.route(&head(method, &path, BEARER, Some(body.len() as u64)), &mut { body }).status
        };
        let data = vec![7; 2 << 20];
        let first = frame(json!({"path": ["a.bin"], "offset": 0}), &data);
        assert_eq!(ask("PUT", &first), 200);
        assert_eq!(ask("PUT", &first), 500, "a frame that does not fit is refused");
        assert_eq!(ask("POST", b""), 200);
        assert_eq!(*fake.copied.lock().unwrap(), [dir.0.join(BATCH).join("a.bin")]);
        assert_eq!(ask("DELETE", b""), 200);
        assert!(!dir.0.join(BATCH).exists());
        assert_eq!(ask("POST", b""), 500, "nothing to paste");
        assert_eq!(ask("GET", b""), 405);
        let huge = head("PUT", &path, BEARER, Some(files::MAX_FRAME + 1));
        assert_eq!(r.route(&huge, &mut std::io::empty()).status, 413);
        let elsewhere = head("PUT", "/v1/files/..", BEARER, Some(0));
        assert_eq!(r.route(&elsewhere, &mut std::io::empty()).status, 404);
        let stranger = head("PUT", &path, "Bearer nope", Some(first.len() as u64));
        assert_eq!(r.route(&stranger, &mut first.as_slice()).status, 401);
        assert!(!dir.0.join(BATCH).exists());
    }

    #[test]
    fn unknown_paths_and_methods_are_refused_after_authentication() {
        let (r, _) = router();
        assert_eq!(r.route(&head("GET", "/", BEARER, None), &mut std::io::empty()).status, 404);
        assert_eq!(r.route(&head("GET", "/v1/offer", BEARER, None), &mut std::io::empty()).status, 404);
        assert_eq!(r.route(&head("POST", "/v1/status", BEARER, Some(0)), &mut std::io::empty()).status, 405);
        assert_eq!(r.route(&head("GET", "/v1/sessions", BEARER, None), &mut std::io::empty()).status, 405);
        assert_eq!(
            r.route(&head("GET", "/", "Bearer nope", None), &mut std::io::empty()).status,
            401,
            "nothing is public"
        );
    }

    #[test]
    fn a_slot_is_returned_even_when_the_handler_panics() {
        let slots = Slots::default();
        for _ in 0..(MAX_IN_FLIGHT * 2) {
            let slot = slots.try_acquire(MAX_IN_FLIGHT).expect("a slot is free");
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _slot = slot;
                panic!("handler failed");
            }));
            assert!(outcome.is_err());
            assert_eq!(slots.in_flight(), 0, "the panicking handler gave its slot back");
        }
    }

    /// Both ends of a connection: the caller's, and the agent's.
    fn connection() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let caller = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        caller.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        (caller, listener.accept().unwrap().0)
    }
    /// What the gateway gets for the pieces it sends, and whether a session was started.
    fn exchange(pieces: &[&str], limit: Duration) -> (String, bool) {
        let (mut caller, stream) = connection();
        let (r, fake) = router();
        let served = std::thread::spawn(move || {
            let reply = answer(&r, &stream, "100.64.0.10".parse().unwrap(), limit);
            send(&stream, &reply)
        });
        for piece in pieces {
            caller.write_all(piece.as_bytes()).unwrap();
            std::thread::sleep(Duration::from_millis(20));
        }
        let mut text = String::new();
        caller.read_to_string(&mut text).unwrap();
        drop(caller);
        served.join().unwrap().unwrap();
        (text, fake.started.load(SeqCst))
    }
    fn session_request(length: usize) -> String {
        format!(
            "POST /v1/sessions?x=1 HTTP/1.1\r\nhost: 100.64.0.20:18471\r\nauthorization: {BEARER}\r\n\
             content-type: application/json\r\ncontent-length: {length}\r\n\r\n"
        )
    }

    #[test]
    fn a_request_of_the_gateway_is_answered_however_its_bytes_are_cut() {
        let whole = session_request(GOOD_BODY.len()) + GOOD_BODY;
        let (start, end) = whole.split_at(40);
        let (middle, last) = end.split_at(end.len() - 10);
        for pieces in [&[whole.as_str()][..], &[start, middle, last]] {
            let (text, started) = exchange(pieces, TRANSFER_LIMIT);
            assert!(text.starts_with("HTTP/1.1 200 \r\n"), "{text}");
            assert!(text.ends_with(r#"{"sdp":"v=0\r\nanswer"}"#), "{text}");
            assert!(started);
        }
        let status = format!("GET /v1/status HTTP/1.1\r\nHost: 100.64.0.20:18471\r\nAuthorization: {BEARER}\r\n\r\n");
        assert!(exchange(&[&status], TRANSFER_LIMIT).0.contains(r#""screen":"granted""#));
    }

    #[test]
    fn a_request_that_never_ends_is_answered_at_the_limit() {
        let limit = Duration::from_millis(200);
        for (piece, status) in [
            ("GET /v1/status HTT".to_string(), 408),
            (session_request(500) + "{", 400),
            ("nonsense\r\n\r\n".to_string(), 400),
            (format!("GET / HTTP/1.1\r\nX: {}", "x".repeat(MAX_HEAD)), 431),
            // The declared length is not reserved, and the bytes that did come do not lose the answer.
            (session_request(1_000_000_000_000_000) + &"x".repeat(100_000), 413),
            (session_request(5).replace(BEARER, "Bearer wrong") + "hello", 401),
        ] {
            let (text, started) = exchange(&[&piece], limit);
            assert!(text.starts_with(&format!("HTTP/1.1 {status} ")), "{status}: {text}");
            assert!(!started);
        }
    }

    #[test]
    fn strangers_get_403_and_cannot_stop_the_listening() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (r, _) = router();
        std::thread::spawn(move || accept_all(&listener, &Arc::new(r)));
        // The caller is 127.0.0.1, which is not the gateway. install.sh relies on this 403.
        let refused = || {
            let mut caller = TcpStream::connect(address).unwrap();
            caller.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            let _ = caller.write_all(b"GET /v1/status HTTP/1.1\r\nHost: x\r\n\r\n");
            let mut text = String::new();
            let _ = caller.read_to_string(&mut text);
            text.starts_with("HTTP/1.1 403 ")
        };
        assert!(refused());
        // The three ways that took the agent down when a library read the request first.
        let mut callers = Vec::new();
        for request in [
            "POST / HTTP/1.1\r\nContent-Length: 1000000000000000\r\n\r\n",
            "POST / HTTP/1.1\r\nContent-Length: 2000\r\n\r\n",
            "",
        ] {
            for _ in 0..30 {
                let mut caller = TcpStream::connect(address).unwrap();
                let _ = caller.write_all(request.as_bytes());
                callers.push(caller);
            }
        }
        std::thread::sleep(HANG_UP_LIMIT + Duration::from_millis(500));
        assert!(refused(), "the strangers still hold their ends open");
    }

    #[test]
    fn slots_are_limited_and_freed_one_by_one() {
        let slots = Slots::default();
        let held: Vec<_> = (0..MAX_IN_FLIGHT).map(|_| slots.try_acquire(MAX_IN_FLIGHT).unwrap()).collect();
        assert!(slots.try_acquire(MAX_IN_FLIGHT).is_none());
        assert_eq!(slots.in_flight(), MAX_IN_FLIGHT, "a refused attempt does not keep a slot");
        drop(held);
        assert_eq!(slots.in_flight(), 0);
        assert!(slots.try_acquire(MAX_IN_FLIGHT).is_some());
    }
}
