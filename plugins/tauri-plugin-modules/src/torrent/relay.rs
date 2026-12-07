//! Loopback HTTP relay for selected torrent files.
//!
//! A `<video>` element cannot read from the librqbit session directly: the
//! bytes live inside the torrent engine and must be served over HTTP with
//! `Range` support so the player can seek. This module keeps the torrent
//! handle inside the Rust process and exposes a stable
//! `http://127.0.0.1:<port>/stream/<session>` endpoint per selected file.
//!
//! Each request creates a fresh [`librqbit`] `FileStream` (a seekable
//! `AsyncRead` over the torrent's pieces), seeks it to the requested offset
//! and streams exactly the requested window back. Piece availability is
//! handled by the stream itself: a read on a missing piece parks the task and
//! wakes it when the piece arrives, so a seek into an undownloaded region
//! simply waits instead of failing.
//!
//! The torrent's *initialization* is waited for the same way. `stream()` refuses
//! a torrent whose storage is not open yet ("invalid state: initializing"), and a
//! 130 GB / 1372-file torrent stays in that state for minutes while librqbit
//! checksums the pieces. Answering `503` there is fatal: a browser media element
//! does not retry a `503`, it stops with error code 4 and never recovers. The
//! first request is therefore parked until initialization lands and answered with
//! `206` right after, so the player only ever sees a buffering wait.
//!
//! Only loopback traffic is accepted: the listener binds `127.0.0.1` with an
//! ephemeral port, so nothing is reachable from the network and no torrent
//! metadata (infohash, tracker, peer) is ever exposed to the webview.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use librqbit::ManagedTorrent;
use tokio::net::TcpListener;
use tokio::sync::{watch, OnceCell};
use tokio_util::io::ReaderStream;

use super::mkv::{VirtualVoidRange, VOID_HEADER_LEN};

/// Upper bound on registered sessions. Each selected video/subtitle registers
/// one; a user who opens many torrents would otherwise grow the map forever.
/// The oldest session is evicted first.
const MAX_SESSIONS: usize = 16;

/// Read chunk size handed to the response body stream.
const CHUNK_SIZE: usize = 64 * 1024;

/// How long a `stream_file` GET may wait for the void-probe to resolve.
///
/// A video MKV's void range is undetermined until [`spawn_head_bootstrap`]'s
/// leading-header probe finishes. `mpv`'s first `Range: bytes=0-` can arrive
/// before that probe has pulled enough pieces to read the header, so without a
/// wait the request would lock in `no void` and download the whole 71 MiB of
/// embedded fonts. This bounds that wait so a slow probe degrades to the old
/// (correct, just slower) behaviour instead of hanging the GET forever. The
/// probe only needs a handful of pieces, so 15 s is generous.
const VOID_PROBE_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

/// How long a request may stay parked while the torrent finishes initializing.
///
/// librqbit opens a torrent's storage only after its initial piece check, and on
/// a 130 GB / 1372-file torrent that check runs for minutes. The browser's first
/// `Range` request is held open for that whole window instead of being answered
/// `503` — a media element never retries a `503`, so an early refusal is a
/// permanent playback failure, while a parked request is just a buffering wait
/// the player already shows a spinner for.
const STREAM_INIT_TIMEOUT: Duration = Duration::from_secs(300);

/// Poll interval between `stream()` probes after initialization resolved.
/// `wait_until_initialized` itself parks on the torrent's notify handle, so this
/// only bounds the re-probe of a torrent that is already past initializing.
const STREAM_INIT_RETRY: Duration = Duration::from_millis(500);

/// How many `stream()` re-probes are allowed once initialization resolved.
///
/// `wait_until_initialized` returns immediately on an already-initialized
/// torrent, so an unbounded retry loop would spin every [`STREAM_INIT_RETRY`]
/// for the whole [`STREAM_INIT_TIMEOUT`] whenever the file is genuinely
/// unaddressable (storage closed, file removed). Eight probes ≈ 4 s is enough
/// for the transient window right after the piece check and short enough that a
/// dead file fails fast.
const STREAM_INIT_MAX_RETRIES: u32 = 8;

static RELAY: OnceCell<Arc<Relay>> = OnceCell::const_new();

/// Get the process-wide relay, starting the listener on first use.
///
/// Binding happens exactly once; later calls reuse the same port so previously
/// handed-out local URLs stay valid for the lifetime of the process.
pub(crate) async fn ensure() -> Result<Arc<Relay>, String> {
    RELAY.get_or_try_init(Relay::start).await.map(Arc::clone)
}

/// Get the relay only if it was already started.
///
/// Cancel paths must not spin up the listener as a side effect of cleanup.
pub(crate) fn existing() -> Option<Arc<Relay>> {
    RELAY.get().cloned()
}

struct Session {
    handle: Arc<ManagedTorrent>,
    /// Plugin-level torrent id (`add_torrent`'s `id`). Kept so a cancelled
    /// torrent can unregister every relay URL it produced instead of leaving
    /// dead sessions in the map until eviction.
    torrent_id: String,
    file_id: usize,
    mime: String,
    /// Monotonic registration order, used for oldest-first eviction.
    seq: u64,
    /// Resolution state of the session's virtual `Void` range.
    ///
    /// Three states on one channel:
    ///
    /// - `None` — undetermined. A video MKV starts here and the head-bootstrap
    ///   probe resolves it (see [`VOID_PROBE_WAIT`]).
    /// - `Some(None)` — no huge `Attachments` to void; serve everything from
    ///   the torrent as normal.
    /// - `Some(Some(range))` — a huge `Attachments` was detected; `[range]` is
    ///   served as a virtual `Void` without touching the torrent.
    ///
    /// A `watch` channel (not a plain lock) because `stream_file` needs to
    /// *wait* for resolution when `mpv`'s first GET races the probe, and a
    /// `watch::Receiver` is the cheapest way to park until it flips.
    void_probe: watch::Sender<Option<Option<VirtualVoidRange>>>,
}

/// Default per-stream readahead for the player-driven relay stream before the
/// first `select_torrent_files` call tunes it from the RAM budget. Matches
/// librqbit's `PER_STREAM_BUF_DEFAULT`.
const DEFAULT_PLAYER_READAHEAD_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) struct Relay {
    base_url: String,
    sessions: Mutex<HashMap<String, Session>>,
    counter: AtomicU64,
    /// Readahead window handed to every relay-opened `FileStream`. Tuned from
    /// the process RAM budget by `select_torrent_files`; the probe in
    /// `wait_streamable` always uses `0` so a transient open registers no
    /// scheduler window.
    player_readahead_bytes: AtomicU64,
}

impl Relay {
    async fn start() -> Result<Arc<Relay>, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|err| format!("failed to bind torrent relay listener: {err}"))?;
        let addr = listener
            .local_addr()
            .map_err(|err| format!("failed to read torrent relay address: {err}"))?;

        let relay = Arc::new(Relay {
            base_url: format!("http://{addr}"),
            sessions: Mutex::new(HashMap::new()),
            counter: AtomicU64::new(0),
            player_readahead_bytes: AtomicU64::new(DEFAULT_PLAYER_READAHEAD_BYTES),
        });

        let router = Router::new()
            .route("/stream/{id}", get(handle_stream).options(handle_options))
            .with_state(Arc::clone(&relay));

        tokio::spawn(async move {
            if let Err(err) = axum::serve(listener, router).await {
                eprintln!("torrent relay stopped: {err}");
            }
        });

        Ok(relay)
    }

    /// Register one torrent file and return the local URL that serves it.
    ///
    /// `probe_void` selects the session's initial void-probe state: `true` for a
    /// video whose container may carry a huge `Attachments` block (the session
    /// waits for the head-bootstrap probe), `false` for anything else (an
    /// audio-only file, a subtitle, a non-Matroska container) which is resolved
    /// to "no void" immediately so its GETs are never made to wait.
    pub(crate) fn register(
        &self,
        torrent_id: &str,
        handle: Arc<ManagedTorrent>,
        file_id: usize,
        mime: &str,
        probe_void: bool,
    ) -> String {
        let (id, seq) = self.next_id();
        let mut sessions = self.lock_sessions();

        if sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, session)| session.seq)
                .map(|(key, _)| key.clone())
            {
                sessions.remove(&oldest);
            }
        }

        // `None` = "probe pending"; `Some(None)` = "resolved, nothing to void".
        let initial = if probe_void { None } else { Some(None) };
        let (void_probe, _) = watch::channel(initial);
        sessions.insert(
            id.clone(),
            Session {
                torrent_id: torrent_id.to_string(),
                handle,
                file_id,
                mime: mime.to_string(),
                seq,
                void_probe,
            },
        );
        drop(sessions);

        format!("{}/stream/{}", self.base_url, id)
    }

    /// Resolve a session's void-probe state, addressed by torrent + file index
    /// (the background bootstrap only knows the torrent id and which file it is
    /// warming, not the opaque session id).
    ///
    /// `range` is `Some(detected)` when a huge `Attachments` was found and
    /// `None` when there is nothing to void. This is the single completion
    /// point every probe path funnels through — detection hit, detection miss,
    /// non-Matroska, probe timeout or probe error — so a GET is never left
    /// waiting on a probe that will never report back.
    pub(crate) fn resolve_void_range_by_torrent(
        &self,
        torrent_id: &str,
        file_id: usize,
        range: Option<VirtualVoidRange>,
    ) -> bool {
        let mut sessions = self.lock_sessions();
        // Resolve EVERY matching session, not just the first. A torrent can
        // legitimately have more than one (e.g. two URLs mounted for the same
        // file), and leaving one unresolved would leave a GET parked on it.
        let mut resolved_any = false;
        for session in sessions
            .values_mut()
            .filter(|s| s.torrent_id == torrent_id && s.file_id == file_id)
        {
            session.void_probe.send_replace(Some(range));
            resolved_any = true;
        }
        resolved_any
    }

    /// Drop every relay session belonging to a torrent.
    ///
    /// Called when the torrent is cancelled: the handles are gone, so the URLs
    /// would only answer `503` while still counting against [`MAX_SESSIONS`].
    pub(crate) fn unregister_torrent(&self, torrent_id: &str) {
        let mut sessions = self.lock_sessions();
        sessions.retain(|_, session| session.torrent_id != torrent_id);
    }

    /// Tune the readahead window handed to every relay-opened `FileStream`,
    /// derived from the process RAM budget by `select_torrent_files`.
    pub(crate) fn set_player_readahead(&self, bytes: u64) {
        self.player_readahead_bytes.store(bytes, Ordering::Relaxed);
    }

    /// The readahead window this relay opens player streams with.
    pub(crate) fn player_readahead_bytes(&self) -> u64 {
        self.player_readahead_bytes.load(Ordering::Relaxed)
    }

    fn lookup(&self, id: &str) -> Option<(Arc<ManagedTorrent>, usize, String, watch::Receiver<Option<Option<VirtualVoidRange>>>)> {
        self.lock_sessions().get(id).map(|session| {
            (
                session.handle.clone(),
                session.file_id,
                session.mime.clone(),
                session.void_probe.subscribe(),
            )
        })
    }

    fn lock_sessions(&self) -> std::sync::MutexGuard<'_, HashMap<String, Session>> {
        // A poisoned lock means another task panicked while holding it; the map
        // itself is still structurally sound, so recover instead of panicking
        // the whole playback path.
        self.sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn next_id(&self) -> (String, u64) {
        let seq = self.counter.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or(0);
        (format!("{nanos:x}{seq:x}"), seq)
    }
}

/// A single-range `Range` request as understood by the relay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ByteRange {
    /// `bytes=start-end`
    FromTo(u64, u64),
    /// `bytes=start-`
    From(u64),
    /// `bytes=-suffix`
    Suffix(u64),
}

/// Parse a single-range `Range: bytes=...` header value.
///
/// Multi-range requests (`bytes=0-1,4-5`) and anything malformed return `None`.
/// Browsers only ever send a single range to media elements, so rejecting the
/// rest keeps the serving logic honest instead of guessing.
pub(crate) fn parse_range_header(value: &str) -> Option<ByteRange> {
    let value = value.trim();
    let (unit, spec) = value.split_once('=')?;
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return None;
    }
    if spec.contains(',') {
        return None;
    }
    let (start, end) = spec.split_once('-')?;
    let start = start.trim();
    let end = end.trim();

    match (start.is_empty(), end.is_empty()) {
        (true, true) => None,
        (true, false) => {
            let len = end.parse::<u64>().ok()?;
            if len == 0 {
                None
            } else {
                Some(ByteRange::Suffix(len))
            }
        }
        (false, true) => Some(ByteRange::From(start.parse::<u64>().ok()?)),
        (false, false) => {
            let start = start.parse::<u64>().ok()?;
            let end = end.parse::<u64>().ok()?;
            if end < start {
                None
            } else {
                Some(ByteRange::FromTo(start, end))
            }
        }
    }
}

/// Resolve a parsed range against the file length.
///
/// Returns `(start, length)` for a servable window, or `None` when the range
/// lies entirely outside the file (→ `416`).
pub(crate) fn resolve_range(range: ByteRange, file_len: u64) -> Option<(u64, u64)> {
    if file_len == 0 {
        return None;
    }
    match range {
        ByteRange::FromTo(start, end) => {
            if start >= file_len {
                return None;
            }
            let end = end.min(file_len - 1);
            Some((start, end - start + 1))
        }
        ByteRange::From(start) => {
            if start >= file_len {
                return None;
            }
            Some((start, file_len - start))
        }
        ByteRange::Suffix(len) => {
            let start = file_len.saturating_sub(len);
            Some((start, file_len - start))
        }
    }
}

// --- CORS -----------------------------------------------------------------
//
// The webview origin (`http://tauri.localhost` on Windows, `https://localhost`
// on Android) differs from the relay's `http://127.0.0.1:<port>`, so every
// request the `<video>` element makes is cross-origin. A missing
// `Access-Control-Allow-Origin` on *any* status — preflight, 404, 503, 500 —
// makes the browser reject the response and the media pipeline dies with a
// CORS error before a single byte is decoded.

const CORS_ORIGIN: &str = "*";
const CORS_METHODS: &str = "GET, HEAD, OPTIONS";
const CORS_HEADERS: &str = "Range, Content-Type, Accept";
const CORS_EXPOSE_HEADERS: &str = "Content-Length, Content-Range, Accept-Ranges";
const CORS_MAX_AGE: &str = "86400";

/// Attach the full CORS header set to a response.
///
/// Applied at the single exit point of every handler so success, error and
/// preflight responses are indistinguishable to the browser's CORS check.
fn with_cors(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static(CORS_ORIGIN),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_METHODS),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(CORS_HEADERS),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(CORS_EXPOSE_HEADERS),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static(CORS_MAX_AGE),
    );
    response
}

/// Answer the CORS preflight for a stream URL.
///
/// `OPTIONS` never touches the torrent: the browser only wants permission to
/// send the real ranged `GET`, so the answer is an empty `204` plus headers.
async fn handle_options() -> Response {
    with_cors(StatusCode::NO_CONTENT.into_response())
}

/// Serve `GET`/`HEAD /stream/<id>` from the registered torrent file.
///
/// Wraps [`stream_file`] so that every possible status leaves with the CORS
/// header set — there is no error path that can slip past the browser check.
async fn handle_stream(
    State(relay): State<Arc<Relay>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    with_cors(stream_file(relay, id, headers).await)
}

/// Why a stream could not be opened for a registered session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StreamWait {
    /// The torrent never left `Initializing` inside [`STREAM_INIT_TIMEOUT`].
    Timeout,
    /// The torrent is in an error state or the file is no longer addressable;
    /// no amount of waiting can make it streamable.
    Unavailable,
}

/// Status the relay answers when a stream cannot be opened at all.
///
/// Deliberately not `404`/`500`: the session exists and the request is valid, the
/// torrent just is not servable — and `503` is the honest signal for that.
fn unavailable_status() -> StatusCode {
    StatusCode::SERVICE_UNAVAILABLE
}

/// Wait until `file_id` can be streamed, parking on the torrent's own state.
///
/// The fast path is a single `stream()` probe: a live or paused torrent whose
/// storage is open returns `Ok` and the caller re-opens the stream itself. Every
/// other case waits for initialization to finish and then re-probes, so a
/// torrent that needs minutes to checksum never produces a `503` that the
/// browser would treat as fatal.
async fn wait_streamable(handle: &Arc<ManagedTorrent>, file_id: usize) -> Result<(), StreamWait> {
    // `stream()` only succeeds once the storage is open; the error text is
    // deliberately dropped because librqbit's message can carry cache paths and
    // no torrent detail may reach the webview. `readahead = 0` keeps this
    // transient probe from registering a scheduler window — the real stream is
    // opened separately with the tuned readahead.
    if handle
        .clone()
        .stream_with_options(file_id, librqbit::StreamOptions::new(0))
        .await
        .is_ok()
    {
        return Ok(());
    }

    let deadline = tokio::time::Instant::now() + STREAM_INIT_TIMEOUT;
    let budget = deadline.saturating_duration_since(tokio::time::Instant::now());
    // Parks until the state changes; an error state can never become
    // streamable, so it fails at once instead of burning the budget.
    match tokio::time::timeout(budget, handle.wait_until_initialized()).await {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return Err(StreamWait::Unavailable),
        Err(_) => return Err(StreamWait::Timeout),
    }

    // Initialization is done. A handful of bounded re-probes covers the short
    // window where storage is still being opened; past that the file is not
    // servable and retrying cannot change it, so stop instead of spinning.
    for _ in 0..STREAM_INIT_MAX_RETRIES {
        if handle
            .clone()
            .stream_with_options(file_id, librqbit::StreamOptions::new(0))
            .await
            .is_ok()
        {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(StreamWait::Timeout);
        }
        tokio::time::sleep(STREAM_INIT_RETRY).await;
    }

    if handle
        .clone()
        .stream_with_options(file_id, librqbit::StreamOptions::new(0))
        .await
        .is_ok()
    {
        Ok(())
    } else {
        Err(StreamWait::Unavailable)
    }
}

/// The response is `206 Partial Content` whenever the client sent a usable
/// `Range`, with `Content-Range`/`Content-Length` describing exactly the bytes
/// that follow, which is what lets the `<video>` element seek natively.
///
/// Any window that overlaps the session's virtual `Void` range is served from
/// memory (a 9-byte `Void` header at the range start, then zeros) instead of
/// the torrent, so the huge embedded `Attachments` block is never downloaded.
async fn stream_file(relay: Arc<Relay>, id: String, headers: HeaderMap) -> Response {
    let Some((handle, file_id, mime, void_probe)) = relay.lookup(&id) else {
        return (StatusCode::NOT_FOUND, "unknown stream session").into_response();
    };

    // Hold the request until the torrent can actually serve bytes. Returning
    // `503` here instead is what used to kill playback outright: Chrome stops a
    // media element on the first `503` and never retries it.
    if let Err(wait) = wait_streamable(&handle, file_id).await {
        // The message stays generic: no torrent detail may reach the webview.
        return match wait {
            StreamWait::Timeout => {
                (unavailable_status(), "torrent stream still initializing").into_response()
            }
            StreamWait::Unavailable => {
                (unavailable_status(), "torrent stream unavailable").into_response()
            }
        };
    }

    let stream = match handle
        .clone()
        .stream_with_options(
            file_id,
            librqbit::StreamOptions::new(relay.player_readahead_bytes()),
        )
        .await
    {
        Ok(stream) => stream,
        Err(_) => {
            // The torrent stopped being streamable between the wait and this
            // call (cancelled, removed). The message stays generic.
            return (unavailable_status(), "torrent stream unavailable").into_response();
        }
    };

    let file_len = stream.len();
    let mut status = StatusCode::OK;
    let mut start = 0_u64;
    let mut length = file_len;

    if let Some(raw) = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
    {
        let Some(range) = parse_range_header(raw) else {
            return (StatusCode::RANGE_NOT_SATISFIABLE, "unsupported range").into_response();
        };
        match resolve_range(range, file_len) {
            Some((range_start, range_len)) => {
                status = StatusCode::PARTIAL_CONTENT;
                start = range_start;
                length = range_len;
            }
            None => {
                return (StatusCode::RANGE_NOT_SATISFIABLE, "range not satisfiable")
                    .into_response();
            }
        }
    }

    // Resolve the virtual `Void` range before opening the torrent stream. A
    // video MKV's range is published by the background head-bootstrap probe,
    // which may still be pulling the leading header when this GET arrives, so
    // wait a bounded interval for it. Without this wait the first request would
    // lock in `no void` and stream the whole embedded `Attachments` block —
    // exactly the stall this feature exists to prevent. Non-video / non-MKV
    // sessions are pre-resolved at register time, so they never wait here.
    let void = {
        let mut rx = void_probe;
        if rx.borrow().is_none() {
            let _ = tokio::time::timeout(VOID_PROBE_WAIT, rx.wait_for(|v| v.is_some())).await;
        }
        let resolved = rx.borrow().clone();
        resolved.flatten()
    };

    let end = start + length;

    // CORS headers are added by `with_cors` at the handler exit point so the
    // error paths carry exactly the same set as this success path.
    let mut builder = Response::builder()
        .status(status)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_LENGTH, length);

    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{file_len}", start + length - 1),
        );
    }
    if let Ok(value) = HeaderValue::from_str(&mime) {
        builder = builder.header(header::CONTENT_TYPE, value);
    }

    // `take` is replaced by [`void_aware_stream`], which bounds the body to the
    // requested window AND substitutes the virtual `Void` content for any
    // overlap, so a window inside the embedded `Attachments` never touches the
    // torrent.
    let body = Body::from_stream(ReaderStream::with_capacity(
        void_aware_stream(stream, start, end, void),
        CHUNK_SIZE,
    ));

    builder.body(body).unwrap_or_else(|_| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "failed to build relay response",
        )
            .into_response()
    })
}

/// Async reader over one served window `[start, end)` that substitutes the
/// virtual `Void` content for any overlap with `void`, touching the torrent
/// only for the real (non-void) portions.
///
/// The stream is owned outright and re-seeked between the (at most two) real
/// segments, so no aliasing or double-use is possible.
struct VoidAwareReader<S> {
    stream: S,
    /// Absolute file offset of the next byte the reader will produce.
    cursor: u64,
    end: u64,
    void: Option<VirtualVoidRange>,
    /// Whether `stream` has been seeked to the start of the real segment the
    /// cursor currently sits in. Reset when the cursor crosses into a new
    /// real segment so exactly one seek is issued per segment.
    positioned: bool,
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin> VoidAwareReader<S> {
    /// The real (non-void) run the cursor currently sits in, if any.
    fn real_segment_at(&self, pos: u64) -> Option<(u64, u64)> {
        let Some(v) = self.void else {
            return Some((pos, self.end));
        };
        // Inside the void: no real bytes here.
        if pos >= v.start && pos < v.end {
            return None;
        }
        // Before the void: real run ends where the void starts (or window end).
        if pos < v.start {
            return Some((pos, v.start.min(self.end)));
        }
        // After the void: real run from here to the window end.
        Some((pos, self.end))
    }
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin> tokio::io::AsyncRead
    for VoidAwareReader<S>
{
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.cursor >= self.end {
            return std::task::Poll::Ready(Ok(()));
        }
        let pos = self.cursor;
        match self.real_segment_at(pos) {
            None => {
                // Serve void bytes from memory: a 9-byte Void header at the
                // void start, then zero padding. Never touches the torrent.
                let Some(v) = self.void else {
                    return std::task::Poll::Ready(Ok(()));
                };
                let void_end = v.end.min(self.end);
                let cap = buf.remaining().min((void_end - pos) as usize);
                let n = self.write_void_bytes(buf, pos, v, cap);
                self.cursor += n as u64;
                // Crossing out of the void into a later real run must seek.
                self.positioned = false;
                std::task::Poll::Ready(Ok(()))
            }
            Some((seg_start, seg_end)) => {
                // Position the torrent stream at this real segment's start the
                // first time we touch it and again after crossing the void; a
                // real run served in several `poll_read` calls seeks only once.
                if !self.positioned {
                    std::pin::Pin::new(&mut self.stream)
                        .start_seek(std::io::SeekFrom::Start(seg_start))?;
                    std::task::ready!(S::poll_complete(
                        std::pin::Pin::new(&mut self.stream),
                        cx,
                    ))?;
                    self.positioned = true;
                }
                // Read only up to the segment's end so the stream can never run
                // past the void (or window) edge. `cap` is that bound clamped to
                // the caller's buffer, so handing over the unfilled prefix of
                // exactly `cap` bytes is zero-copy (no scratch, no extra
                // initialization) and, when the segment covers the whole buffer,
                // it is simply the full buffer. Track the filled-length delta so
                // `cursor` advances by exactly what the stream wrote.
                let cap = buf.remaining().min((seg_end - pos) as usize);
                let taken = {
                    let unfilled = buf.initialize_unfilled();
                    let mut bounded = tokio::io::ReadBuf::new(&mut unfilled[..cap]);
                    match std::pin::Pin::new(&mut self.stream).poll_read(cx, &mut bounded) {
                        std::task::Poll::Ready(Ok(())) => bounded.filled().len(),
                        std::task::Poll::Ready(Err(err)) => {
                            return std::task::Poll::Ready(Err(err));
                        }
                        std::task::Poll::Pending => return std::task::Poll::Pending,
                    }
                };
                buf.advance(taken);
                self.cursor += taken as u64;
                // Exhausting the segment means the next poll lands in the void or
                // ends the window; re-seek before the next real run.
                if pos + taken as u64 >= seg_end {
                    self.positioned = false;
                }
                std::task::Poll::Ready(Ok(()))
            }
        }
    }
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin> VoidAwareReader<S> {
    /// Write up to `cap` virtual-Void bytes starting at file offset `pos` into
    /// `buf`, returning how many were written.
    ///
    /// The first [`VOID_HEADER_LEN`] bytes of the void are the replacement
    /// `Void` header; everything after is zero padding. A window may begin part
    /// way through the header (e.g. a `bytes=1003-` GET that lands inside it),
    /// so the header is indexed from `pos - void.start` rather than assumed to
    /// start at the window boundary. No allocation: the zero tail is written
    /// straight into the caller's unfilled buffer.
    fn write_void_bytes(
        &self,
        buf: &mut tokio::io::ReadBuf<'_>,
        pos: u64,
        v: VirtualVoidRange,
        cap: usize,
    ) -> usize {
        let n = self.write_void_header_prefix(buf, pos, v, cap);
        if n < cap {
            // Zero-fill the remainder of the void directly in the buffer.
            let zeros = cap - n;
            let unfilled = buf.initialize_unfilled();
            unfilled[..zeros].fill(0);
            buf.advance(zeros);
        }
        cap
    }

    /// Copy whatever part of the replacement `Void` header covers `pos`, if
    /// any, returning the number of header bytes written (0 when `pos` is
    /// already past the header).
    fn write_void_header_prefix(
        &self,
        buf: &mut tokio::io::ReadBuf<'_>,
        pos: u64,
        v: VirtualVoidRange,
        cap: usize,
    ) -> usize {
        if pos >= v.start + VOID_HEADER_LEN as u64 {
            return 0;
        }
        let hdr_off = (pos - v.start) as usize;
        let header = v.void_header();
        let take = cap.min(VOID_HEADER_LEN - hdr_off);
        buf.put_slice(&header[hdr_off..hdr_off + take]);
        take
    }
}

/// Build a byte stream over `[start, end)` of the file that substitutes the
/// virtual `Void` content for any overlap with `void`, reading real bytes only
/// from the non-void portions.
fn void_aware_stream<S>(
    stream: S,
    start: u64,
    end: u64,
    void: Option<VirtualVoidRange>,
) -> VoidAwareReader<S>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin + Send + 'static,
{
    VoidAwareReader {
        stream,
        cursor: start,
        end,
        void,
        positioned: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cors_headers_survive_every_status() {
        // The webview rejects a response with no `Access-Control-Allow-Origin`
        // even when the status is an error, so every relay exit path must
        // carry the same header set.
        for status in [
            StatusCode::OK,
            StatusCode::PARTIAL_CONTENT,
            StatusCode::NO_CONTENT,
            StatusCode::NOT_FOUND,
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::RANGE_NOT_SATISFIABLE,
            StatusCode::INTERNAL_SERVER_ERROR,
        ] {
            let response = with_cors(status.into_response());
            let headers = response.headers();
            assert_eq!(
                headers
                    .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                    .and_then(|value| value.to_str().ok()),
                Some("*"),
                "missing allow-origin for {status}"
            );
            let allow_methods = headers
                .get(header::ACCESS_CONTROL_ALLOW_METHODS)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default();
            assert!(allow_methods.contains("GET"));
            assert!(allow_methods.contains("HEAD"));
            assert!(allow_methods.contains("OPTIONS"));
            let allow_headers = headers
                .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_ascii_lowercase();
            // `Range` is what the `<video>` element needs to seek at all.
            assert!(allow_headers.contains("range"));
            assert!(headers.contains_key(header::ACCESS_CONTROL_MAX_AGE));
        }
    }

    #[tokio::test]
    async fn preflight_is_an_empty_204_with_cors() {
        let response = handle_options().await;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|value| value.to_str().ok()),
            Some("*")
        );
    }

    #[test]
    fn both_wait_outcomes_answer_service_unavailable() {
        // Whatever the reason a stream cannot be opened, the browser must get the
        // same retryable status. Anything else (`404`/`500`) would be read as a
        // different failure class, and the message must not leak torrent detail.
        for wait in [StreamWait::Timeout, StreamWait::Unavailable] {
            assert_eq!(unavailable_status(), StatusCode::SERVICE_UNAVAILABLE);
            let response = match wait {
                StreamWait::Timeout => {
                    (unavailable_status(), "torrent stream still initializing").into_response()
                }
                StreamWait::Unavailable => {
                    (unavailable_status(), "torrent stream unavailable").into_response()
                }
            };
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        }
    }

    #[test]
    fn parses_closed_range() {
        assert_eq!(
            parse_range_header("bytes=0-1023"),
            Some(ByteRange::FromTo(0, 1023))
        );
        assert_eq!(
            parse_range_header("  bytes=  500-600 "),
            Some(ByteRange::FromTo(500, 600))
        );
    }

    #[test]
    fn parses_open_and_suffix_ranges() {
        assert_eq!(
            parse_range_header("bytes=2048-"),
            Some(ByteRange::From(2048))
        );
        assert_eq!(
            parse_range_header("bytes=-512"),
            Some(ByteRange::Suffix(512))
        );
    }

    #[test]
    fn rejects_unsupported_ranges() {
        assert!(parse_range_header("bytes=0-1,4-5").is_none());
        assert!(parse_range_header("bytes=-0").is_none());
        assert!(parse_range_header("bytes=600-500").is_none());
        assert!(parse_range_header("bytes=-").is_none());
        assert!(parse_range_header("items=0-1").is_none());
        assert!(parse_range_header("garbage").is_none());
    }

    #[test]
    fn resolves_ranges_against_file_length() {
        assert_eq!(
            resolve_range(ByteRange::FromTo(0, 1023), 2048),
            Some((0, 1024))
        );
        // A closed range past the end is clamped to the last byte.
        assert_eq!(
            resolve_range(ByteRange::FromTo(2000, 9999), 2048),
            Some((2000, 48))
        );
        assert_eq!(resolve_range(ByteRange::From(2000), 2048), Some((2000, 48)));
        // A suffix longer than the file starts at zero.
        assert_eq!(
            resolve_range(ByteRange::Suffix(9999), 2048),
            Some((0, 2048))
        );
        // Out-of-file starts are unsatisfiable.
        assert_eq!(resolve_range(ByteRange::From(2048), 2048), None);
        assert_eq!(resolve_range(ByteRange::FromTo(4096, 8192), 2048), None);
        assert_eq!(resolve_range(ByteRange::From(0), 0), None);
    }

    /// A seekable in-memory file standing in for the torrent `FileStream`.
    /// Filled with a marker byte per offset (`(offset % 251) as u8`) so a
    /// wrong seek or a skipped byte shows up immediately.
    struct FakeFile {
        data: Vec<u8>,
        pos: usize,
    }

    impl FakeFile {
        fn new(data: Vec<u8>) -> Self {
            Self { data, pos: 0 }
        }
    }

    impl tokio::io::AsyncRead for FakeFile {
        fn poll_read(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            let this = self.get_mut();
            let n = buf.remaining().min(this.data.len().saturating_sub(this.pos));
            buf.put_slice(&this.data[this.pos..this.pos + n]);
            this.pos += n;
            std::task::Poll::Ready(Ok(()))
        }
    }

    impl tokio::io::AsyncSeek for FakeFile {
        fn start_seek(
            self: std::pin::Pin<&mut Self>,
            position: std::io::SeekFrom,
        ) -> std::io::Result<()> {
            let this = self.get_mut();
            let target = match position {
                std::io::SeekFrom::Start(n) => n as i64,
                _ => 0,
            };
            if target < 0 || target as usize > this.data.len() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "seek out of range",
                ));
            }
            this.pos = target as usize;
            Ok(())
        }

        fn poll_complete(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<u64>> {
            std::task::Poll::Ready(Ok(self.get_mut().pos as u64))
        }
    }

    async fn read_all<S>(mut reader: S) -> Vec<u8>
    where
        S: tokio::io::AsyncRead + Unpin,
    {
        let mut out = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut reader, &mut out)
            .await
            .unwrap();
        out
    }

    #[tokio::test]
    async fn void_reader_serves_zero_and_skips_torrent_inside_void() {
        // File: 1000 real bytes (0..1000), a 2 KiB "attachments" block we void
        // (1000..3048), then 1000 real bytes (3048..4048).
        let file: Vec<u8> = (0u64..4048).map(|i| (i % 251) as u8).collect();
        let void = VirtualVoidRange {
            start: 1000,
            end: 3048,
        };

        // A window that spans the whole void: the middle must be zeroed and
        // start with the 9-byte Void header, while the surrounding bytes stay
        // byte-exact.
        let reader = void_aware_stream(FakeFile::new(file.clone()), 0, 4048, Some(void));
        let got = read_all(reader).await;
        assert_eq!(got.len(), 4048, "total length preserved");
        assert_eq!(&got[..1000], &file[..1000], "bytes before void untouched");
        assert_eq!(got[1000], 0xEC, "void region opens with the Void ID");
        assert_eq!(got[1001], 0x01, "8-byte VINT marker byte");
        // The full 9-byte header must appear verbatim at the void start.
        assert_eq!(&got[1000..1009], &void.void_header()[..]);
        // Everything from void.start+9 to void.end must be zero.
        assert!(got[1009..3048].iter().all(|b| *b == 0), "void fill is zeros");
        assert_eq!(&got[3048..], &file[3048..], "bytes after void untouched");
    }

    #[tokio::test]
    async fn void_reader_window_starting_mid_header_spans_into_real_tail() {
        // A `bytes=1003-` style GET lands 3 bytes INTO the 9-byte Void header
        // and runs well past `void.end`. The reader must still emit the header's
        // remaining bytes (indexed from the window start, not the void start),
        // then zeros to the void end, then the real bytes after it — never
        // re-emitting the header from the beginning nor shifting the tail.
        let file: Vec<u8> = (0u64..4048).map(|i| (i % 251) as u8).collect();
        let void = VirtualVoidRange {
            start: 1000,
            end: 3048,
        };
        let reader = void_aware_stream(FakeFile::new(file.clone()), 1003, 4048, Some(void));
        let got = read_all(reader).await;

        assert_eq!(got.len(), 4048 - 1003, "window length preserved");
        // got[0..6] == header[3..9]; header is 0xEC 0x01 <7 payload bytes>.
        let header = void.void_header();
        assert_eq!(&got[..6], &header[3..9]);
        // Then zeros up to void.end (window offset 3048-1003 = 2045).
        assert!(got[6..2045].iter().all(|b| *b == 0), "void fill is zeros");
        // Then the real tail is byte-exact.
        assert_eq!(&got[2045..], &file[3048..4048]);
    }

    #[tokio::test]
    async fn void_reader_window_fully_inside_void_never_touches_real_bytes() {
        let file: Vec<u8> = (0u64..4048).map(|i| (i % 251) as u8).collect();
        let void = VirtualVoidRange {
            start: 1000,
            end: 3048,
        };

        // A window entirely inside the void: 9-byte header (only if the window
        // starts at void.start) then zeros — the torrent bytes must not leak.
        let reader = void_aware_stream(FakeFile::new(file.clone()), 1000, 2000, Some(void));
        let got = read_all(reader).await;
        assert_eq!(got.len(), 1000);
        assert_eq!(got[0], 0xEC);
        assert!(got[9..].iter().all(|b| *b == 0));
    }

    #[tokio::test]
    async fn void_reader_without_void_passes_bytes_through() {
        let file: Vec<u8> = (0u64..4096).map(|i| (i % 251) as u8).collect();
        let reader = void_aware_stream(FakeFile::new(file.clone()), 512, 2048, None);
        let got = read_all(reader).await;
        assert_eq!(got, &file[512..2048]);
    }

    #[tokio::test]
    async fn void_reader_window_starting_after_void_is_real() {
        let file: Vec<u8> = (0u64..4048).map(|i| (i % 251) as u8).collect();
        let void = VirtualVoidRange {
            start: 1000,
            end: 3048,
        };
        // Window starts at the byte right after the void (the next real
        // element): pure real bytes.
        let reader = void_aware_stream(FakeFile::new(file.clone()), 3048, 4048, Some(void));
        let got = read_all(reader).await;
        assert_eq!(got, &file[3048..4048]);
    }
}
