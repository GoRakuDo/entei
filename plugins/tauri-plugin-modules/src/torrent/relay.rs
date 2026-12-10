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
use std::future::Future;
use std::pin::Pin;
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
use tokio_util::sync::{CancellationToken, WaitForCancellationFutureOwned};

use super::mkv::{self, VirtualVoidRange, VOID_HEADER_LEN};
use super::tentacle::{AdaptiveShield, RamPieceRegistry, Streamer};

/// Upper bound on registered sessions. Each selected video/subtitle registers
/// one; a user who opens many torrents would otherwise grow the map forever.
/// The oldest session is evicted first.
const MAX_SESSIONS: usize = 16;

/// Upper bound on live main-playback slots a single session keeps at once.
///
/// A modern player opens a video's video and audio tracks (and sometimes a
/// subtitle / extra element) as **independent** concurrent `Range` GETs on the
/// same URL. The old single-slot design treated every new GET as a replacement
/// and cancelled the previous stream unconditionally, so video and audio kept
/// killing each other dozens of times per second and the player sat at
/// `00:00/00:00` for minutes retrying. We keep up to this many live slots
/// concurrently so the parallel track GETs coexist; only genuine re-fetches of
/// the same position, or overflow past the cap, evict a slot.
const MAX_ACTIVE_PLAYER_STREAMS: usize = 4;

/// Read chunk size handed to the response body stream.
const CHUNK_SIZE: usize = 64 * 1024;

/// Read granularity of the inline void judgment (see
/// [`VoidAwareReader::poll_read`]). The leading header is pulled in chunks of
/// this size and judged after every chunk, so a K-On!-style file whose
/// `Attachments` element starts ~15 KiB in resolves on the very first chunk.
const VOID_INLINE_PROBE_CHUNK: usize = 16 * 1024;

/// Upper bound on the leading-header prefix the inline void judgment will
/// accumulate before giving up (mirrors `torrent::HEADER_PROBE_BYTES`). A
/// Matroska header + a couple of top-level element headers fits well inside
/// this, so an unusually large header is the only case that reaches the cap —
/// and giving up there leaves the void UNRESOLVED (never "no fonts"), deferring
/// to the background head bootstrap instead of risking a full font download.
const VOID_INLINE_PROBE_BYTES: usize = 128 * 1024;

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

/// Largest `Range` window still counted as a Tail probe (design §3.4).
///
/// Matroska parks its Cues / SeekHead at the tail and `mpv` probes them with a
/// small read. A real Cues/SeekHead read is tens to hundreds of KiB; a few MiB
/// is a generous ceiling, and keeping the probe window small stops a slow
/// swarm's `Demand` tier from starving the main playback stream. Anything at or
/// under this size inside the tail zone is served as a `Demand` stream that
/// neither moves `playhead_off` nor interrupts the live playback stream; a
/// bigger window is a real seek and goes through the normal interrupt path.
const TAIL_PROBE_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// Floor for the tail zone on large files.
const TAIL_ZONE_MIN_BYTES: u64 = 64 * 1024 * 1024;

/// Ceiling for the tail zone on very large files.
const TAIL_ZONE_MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Largest `Range` window still counted as a *header* probe (design §3.4).
///
/// `mpv` re-reads the EBML header / top-level element headers with tiny closed
/// ranges (`bytes=0-N`). Treating those as probes keeps them from being mistaken
/// for a real seek that would interrupt the live stream.
const HEADER_PROBE_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// Upper bound on the `readahead` window opened for a *probe* `Demand` stream.
///
/// A probe only ever needs to read its own small window, so its scheduler
/// window is clamped to 2 MiB no matter how large the requested range is. This
/// keeps a probe from registering a multi-MiB `Demand` window that competes
/// with the real playback stream for peer slots on a slow swarm. Also reused by
/// the tail prefetch (its `Demand` window is clamped to the same bound, since it
/// only ever needs the Cues / SeekHead).
pub(crate) const PROBE_DEMAND_MAX_BYTES: u64 = 2 * 1024 * 1024;

/// Offset threshold below which a seek-interrupted install is treated as a
/// header re-probe and must NOT clear the shield's STRICT hold.
///
/// `mpv` re-reads the EBML header with a fresh `bytes=0-` GET several times per
/// session; each such open looks like `seek_interrupted` (the live cursor has
/// advanced well past 0) but is a header read, not a content seek. Forgiving the
/// corruption ladder for it would let a hostile swarm reset the shield for free
/// every time the player re-probed. See [`should_reset_shield_on_install`].
const SHIELD_RESET_MIN_SEEK_OFFSET: u64 = HEADER_PROBE_MAX_BYTES;

/// Process-wide source of monotonic stream-slot generations.
///
/// A generation tags one installed main-playback slot. When a cancelled stream's
/// reader drains late and reaches EOF it tries to clear the slot, but it must
/// only succeed if the slot still holds *its* generation — otherwise it would
/// delete a newer stream that superseded it. A process-wide counter makes every
/// install unique (a per-relay `counter` is only bumped on register, not on
/// seek).
static NEXT_SLOT_GENERATION: AtomicU64 = AtomicU64::new(1);

/// Status the relay answers when a live stream was interrupted by a newer seek.
///
/// `499` (nginx's "client closed request") is not in the `http` crate, so it is
/// spelled out. The browser already abandoned this response in favour of the
/// new range, so the exact value only needs to be non-fatal.
fn seek_interrupted_status() -> StatusCode {
    StatusCode::from_u16(499).unwrap_or(StatusCode::BAD_GATEWAY)
}

/// Size of the tail zone examined for Tail probes (design §3.4).
///
/// `clamp(file_len / 20, 64 MiB, 2 GiB)` for normal files, but never more than
/// `file_len / 4` so a tail zone can never swallow most of a small file. A file
/// shorter than 4 bytes (`file_len < 4`) has no meaningful tail zone at all.
fn tail_zone_bytes(file_len: u64) -> u64 {
    let base = (file_len / 20).clamp(TAIL_ZONE_MIN_BYTES, TAIL_ZONE_MAX_BYTES);
    let quarter = file_len / 4;
    if quarter == 0 {
        // Tiny file (`file_len < 4`): there is no meaningful tail to protect.
        // Return 0 so `is_probe_window` never classifies a window inside such a
        // file as a tail probe; the small-window header/void probes still apply.
        return 0;
    }
    base.min(quarter)
}

/// Is a served window `[start, start+length)` a header or tail *probe* rather
/// than a real playback seek?
///
/// Probes are small container-metadata reads (`mpv` reading the EBML header at
/// byte 0, the Cues / SeekHead near the tail, or an element header just before
/// a void). They are served as a [`librqbit::StreamKind::Demand`] stream that
/// neither moves `playhead_off` nor interrupts the live playback stream.
///
/// `closed_range` is `true` only when the client sent a closed range
/// (`bytes=a-b` or `bytes=-suffix`). An open-ended range (`bytes=start-`, or no
/// `Range` at all) is **always** a main playback stream, never a probe: an
/// open-ended read is by definition the start of (or a seek into) continuous
/// playback, while every Cues / header probe is a small bounded window. Treating
/// open-ended requests as probes would let a real tail seek like
/// `bytes=<file_len-10MiB>-` slip past the live-stream interrupt and strand the
/// previous stream.
fn is_probe_window(
    start: u64,
    length: u64,
    file_len: u64,
    void: Option<VirtualVoidRange>,
    closed_range: bool,
) -> bool {
    // An open-ended read is continuous playback, never a metadata probe.
    if !closed_range {
        return false;
    }
    // 1) Tail probe: a small window inside the tail zone.
    if length > 0 && length <= TAIL_PROBE_MAX_BYTES {
        let tail = tail_zone_bytes(file_len);
        if start >= file_len.saturating_sub(tail) {
            return true;
        }
    }
    // 2) Header probe: a small closed window at the start of the file (EBML
    //    header + top-level element headers).
    if start == 0 && length > 0 && length <= HEADER_PROBE_MAX_BYTES {
        return true;
    }
    // 3) Void-header probe: a small closed window that ends at or before a void
    //    element's end. `mpv` reads the element header that *precedes* a huge
    //    `Attachments` block; serving it as a probe keeps the element-header
    //    read from being mistaken for a seek that interrupts playback.
    if length > 0 && length <= HEADER_PROBE_MAX_BYTES {
        if let Some(v) = void {
            if start + length <= v.end {
                return true;
            }
        }
    }
    false
}

static RELAY: OnceCell<Arc<Relay>> = OnceCell::const_new();

/// Get the process-wide relay, starting the listener on first use.
///
/// Binding happens exactly once; later calls reuse the same port so previously
/// handed-out local URLs stay valid for the lifetime of the process.
pub(crate) async fn ensure() -> Result<Arc<Relay>, String> {
    RELAY.get_or_try_init(Relay::start).await.map(Arc::clone)
}

/// The register-time flags a session is seeded with, as a pure function of the
/// caller's `probe_void` / `responsive` arguments.
///
/// `Relay::register` builds a [`Session`] straight from these, so pinning the
/// pair here fixes the exact flag path the relay serves a GET through. The
/// void state starts as `None` ("unresolved — the FIRST body read judges it
/// inline") for a video MKV whose container may carry a huge `Attachments`
/// block, and `Some(None)` ("resolved, nothing to void") for anything else (an
/// audio-only file, a subtitle, a non-Matroska container) so its GETs never
/// judge. `responsive` is passed through unchanged (see
/// [`Session::responsive`]). A pure function (rather than inline logic in
/// `register`) lets the tests cover both the subtitle and video paths without
/// constructing a live [`ManagedTorrent`], which has no public test
/// constructor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RegisterFlags {
    initial_void: Option<Option<VirtualVoidRange>>,
    responsive: bool,
}

fn register_flags(probe_void: bool, responsive: bool) -> RegisterFlags {
    RegisterFlags {
        initial_void: if probe_void { None } else { Some(None) },
        responsive,
    }
}

/// Get the relay only if it was already started.
///
/// Cancel paths must not spin up the listener as a side effect of cleanup.
pub(crate) fn existing() -> Option<Arc<Relay>> {
    RELAY.get().cloned()
}

struct Session {
    /// Live torrent handle backing this session.
    handle: Arc<ManagedTorrent>,
    /// Plugin-level torrent id (`add_torrent`'s `id`). Kept so a cancelled
    /// torrent can unregister every relay URL it produced instead of leaving
    /// dead sessions in the map until eviction.
    torrent_id: String,
    /// The FAST↔STRICT gate for this session's responsive streaming. Shared
    /// with the torrent's `on_corruption` callback, so a hash failure recorded
    /// by librqbit instantly narrows the relay's `pread_available` fast path.
    shield: Arc<AdaptiveShield>,
    /// Whether streams opened for THIS session may use the responsive
    /// (unverified-byte) fast path at all. `true` for a video (FAST streaming is
    /// the whole point and the shield gates corruption), `false` for a subtitle:
    /// a subtitle is persisted/decoded verbatim, so one corrupt byte would be
    /// baked into the rendered text forever — it must only ever receive
    /// SHA-1-`Verified` bytes, regardless of the shield's mode.
    responsive: bool,
    file_id: usize,
    mime: String,
    /// Monotonic registration order, used for oldest-first eviction.
    seq: u64,
    /// Resolution state of the session's virtual `Void` range.
    ///
    /// Three states on one channel:
    ///
    /// - `None` — undetermined. A video MKV starts here and the FIRST body read
///   of a main-playback GET judges it inline (see [`VoidAwareReader::
///   probe_prefix`]); the background head bootstrap may also publish a
///   verdict it reached independently (whoever decides first wins).
    /// - `Some(None)` — no huge `Attachments` to void; serve everything from
    ///   the torrent as normal.
    /// - `Some(Some(range))` — a huge `Attachments` was detected; `[range]` is
    ///   served as a virtual `Void` without touching the torrent.
    ///
    /// A `watch` channel (not a plain lock) because a GET whose inline
    /// judgment races the head bootstrap must be able to observe whichever
    /// verdict lands first and defer to it. The `Sender` is handed out
    /// alongside the `Receiver` (see [`SessionParts::void_probe_sender`]) so
    /// the first main-playback GET can publish the verdict its inline judgment
    /// reached. There is deliberately NO clock-based fallback: an unresolved
    /// void NEVER degrades to "no fonts" — it simply keeps the body waiting
    /// for real bytes until the swarm delivers the header (the HTTP headers
    /// themselves go out immediately, so the player never times out waiting
    /// for a status line).
    void_probe: watch::Sender<Option<Option<VirtualVoidRange>>>,
    /// The live *main playback* stream tracking state ([`SeekSession`]).
    seek: Arc<Mutex<SeekSession>>,
    /// The streamer of the relay session (design §3.3): consumption EWMA + stall-risk
    /// gate, driven by its own background monitor. Cloned into every GET
    /// (served-byte / playhead bumping) and read by the plugin's prefetch
    /// tasks through the shared `prefetch_paused` mirror.
    streamer: Arc<Streamer>,
    /// Fired (at most once, by the FIRST decisive verdict) when a session's
    /// inline void judgment resolves to `Found`. `None` for sessions that can
    /// never carry a voidable block (audio, subtitles, non-Matroska). See
    /// [`VoidFoundCallback`].
    void_found: Option<VoidFoundCallback>,
}

/// Live main-playback tracking state for one relay session (design §3.4
/// `SeekSession`).
///
/// Holds the currently-alive main playback streams so a newly arriving
/// non-probe `Range` GET can (a) decide whether it is a *seek* relative to
/// where the live streams actually are, and (b) cancel the stream(s) it
/// genuinely supersedes. `Arc` because the [`VoidAwareReader`] wrapping each
/// served body shares the same token / cursor / generation to update the
/// cursor and clear its slot on normal completion.
///
/// Multiple slots are kept at once because a player opens its video and audio
/// (and subtitle) tracks as parallel `Range` GETs (see
/// [`MAX_ACTIVE_PLAYER_STREAMS`]). Slots are removed only when they complete,
/// are genuinely superseded by a same-position re-fetch, or overflow the cap.
#[derive(Default)]
struct SeekSession {
    active: Vec<Arc<ActivePlayerStream>>,
}

impl SeekSession {
    /// Cancel every live slot and drop them. Used when the whole session is
    /// torn down (LRU eviction, `unregister_torrent`): every still-connected
    /// GET must die at once.
    fn cancel_all(&mut self) {
        for slot in self.active.drain(..) {
            slot.cancel.cancel();
        }
    }

    /// Drop the slot with the given generation, returning it if present.
    fn remove_generation(&mut self, generation: u64) -> Option<Arc<ActivePlayerStream>> {
        let index = self
            .active
            .iter()
            .position(|s| s.generation == generation)?;
        Some(self.active.remove(index))
    }
}

/// One live main playback stream.
struct ActivePlayerStream {
    /// Cancels this stream's HTTP response (and drops its `FileStream`) when a
    /// real seek supersedes it.
    cancel: CancellationToken,
    /// Absolute file offset of the next byte this stream produced. Updated by
    /// [`VoidAwareReader`] on every read so a *long-lived* `bytes=0-`
    /// connection that has silently advanced hundreds of MB is still detected
    /// as a seek target (a start-offset comparison alone would miss it).
    live_cursor: Arc<AtomicU64>,
    /// Monotonic generation guard. A cancelled stream that drains late must not
    /// clear a *newer* stream's slot; only the current generation may.
    generation: u64,
    /// The absolute offset this stream was opened at. Together with
    /// [`Self::live_cursor`] it bounds the served coverage
    /// `[cursor - readahead, cursor + readahead]` (a window centred on the
    /// live cursor) used by the supersede test in
    /// [`install_player_stream_inner`], and marks an un-started slot
    /// (`cursor == start`) as the preferred overflow-eviction victim.
    start: u64,
}

impl ActivePlayerStream {
    /// Build a fresh stream-slot whose live cursor starts at `start`.
    ///
    /// Shared by the main-playback install path and the throwaway probe slots
    /// so both carry the same generation guard and cursor shape.
    fn new(start: u64, _readahead: u64) -> Arc<Self> {
        Arc::new(Self {
            cancel: CancellationToken::new(),
            live_cursor: Arc::new(AtomicU64::new(start)),
            generation: NEXT_SLOT_GENERATION.fetch_add(1, Ordering::Relaxed),
            start,
        })
    }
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
    /// `void_probe` selects the session's initial void-probe state: `true` for a
    /// video whose container may carry a huge `Attachments` block (the session
    /// waits for the head-bootstrap probe), `false` for anything else (an
    /// audio-only file, a subtitle, a non-Matroska container) which is resolved
    /// to "no void" immediately so its GETs are never made to wait.
    ///
    /// `responsive` selects whether this session's streams may use the
    /// responsive (unverified-byte) fast path: `true` for a video, `false` for a
    /// subtitle (see [`Session::responsive`]). It is passed straight through to
    /// [`librqbit::StreamOptions::with_options`], so a subtitle stream always
    /// waits for `Verified` pieces even while the shield is FAST.
    //
    // 8 args (one over clippy's default of 7): the register-time flags a session
    // is seeded with. `RegisterFlags` already bundles the two that pair up
    // (`probe_void` + `responsive`); the rest are independent, so a struct would
    // just move the lint around. Acknowledged here.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn register(
        &self,
        torrent_id: &str,
        handle: Arc<ManagedTorrent>,
        shield: Arc<AdaptiveShield>,
        file_id: usize,
        mime: &str,
        probe_void: bool,
        responsive: bool,
        ram_registry: Arc<RamPieceRegistry>,
        void_found: Option<VoidFoundCallback>,
    ) -> String {
        let (id, seq) = self.next_id();
        let mut sessions = self.lock_sessions();

        if sessions.len() >= MAX_SESSIONS {
            if let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, session)| session.seq)
                .map(|(key, _)| key.clone())
            {
                if let Some(session) = sessions.remove(&oldest) {
                    // The lock order is always `sessions` → `seek` and the
                    // install/clear helpers never take `sessions`, so blocking
                    // here cannot deadlock; blocking (rather than `try_lock`)
                    // guarantees the evicted session's live stream is actually
                    // cancelled instead of racing a concurrent seek and
                    // dropping the cancel on the floor.
                    let mut seek = session.seek.lock().unwrap_or_else(|p| p.into_inner());
                    seek.cancel_all();
                }
            }
        }

        // `None` = "probe pending"; `Some(None)` = "resolved, nothing to void".
        let flags = register_flags(probe_void, responsive);
        let (void_probe, _) = watch::channel(flags.initial_void);
        // The selected file's length, read once from metadata so the monitor can
        // bound its buffer-ahead read at the file end.
        let file_len = handle
            .with_metadata(|m| {
                m.file_infos
                    .get(file_id)
                    .map(|fi| fi.len)
                    .unwrap_or(0)
            })
            .unwrap_or(0);
        let streamer = Arc::new(Streamer::new());
        // The self-driving monitor samples the RAM registry's contiguous-read
        // metric ahead of the playhead every 1 s. It exits on its own once the
        // last `Streamer` handle drops (session evicted / torrent cancelled).
        let monitor_registry = Arc::clone(&ram_registry);
        let monitor_torrent = handle.id();
        let monitor_file = file_id;
        let monitor_len = file_len;
        streamer.spawn_monitor(move |playhead| {
            // A `monitor_len == 0` (metadata not yet resolved / file length
            // unknown) means the file end is UNKNOWN, so the `playhead >=
            // monitor_len` clamp would fire on every tick and report a
            // permanent zero buffer-ahead (→ permanent risk ON). Skip the
            // clamp entirely and let `readable_run` decide.
            if monitor_len > 0 && playhead >= monitor_len {
                return Some(0);
            }
            monitor_registry.readable_run(monitor_torrent, monitor_file, playhead)
        });
        sessions.insert(
            id.clone(),
            Session {
                torrent_id: torrent_id.to_string(),
                handle,
                shield,
                responsive: flags.responsive,
                file_id,
                mime: mime.to_string(),
                seq,
                void_probe,
                seek: Arc::new(Mutex::new(SeekSession::default())),
                streamer,
                void_found,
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
        // Cancel every live playback stream first so a still-connected GET dies
        // immediately instead of holding a peer slot for the rest of the request.
        for session in sessions.values_mut().filter(|s| s.torrent_id == torrent_id) {
            // Lock order is always `sessions` → `seek` (the install/clear
            // helpers never take `sessions`), so blocking here cannot deadlock
            // and guarantees the live stream is cancelled.
            let mut seek = session.seek.lock().unwrap_or_else(|p| p.into_inner());
            seek.cancel_all();
        }
        sessions.retain(|_, session| session.torrent_id != torrent_id);
    }

    /// Cancel every live playback stream the relay is currently serving.
    ///
    /// Used on teardown paths that remove a session (LRU eviction in
    /// `register`, `cancel_torrent`); each stream's `FileStream` drops on the
    /// next `poll_read` and releases its peer slot at once.
    pub(crate) fn set_player_readahead(&self, bytes: u64) {
        self.player_readahead_bytes.store(bytes, Ordering::Relaxed);
    }

    /// The readahead window this relay opens player streams with.
    pub(crate) fn player_readahead_bytes(&self) -> u64 {
        self.player_readahead_bytes.load(Ordering::Relaxed)
    }

    /// The streamer of the relay session for `(torrent_id, file_id)`, if any.
    ///
    /// The plugin's prefetch tasks read the returned streamer's shared
    /// `prefetch_paused` mirror (design §3.3): while the stall risk is raised
    /// the head bootstrap drops its held stream (freeing the swarm's bandwidth
    /// for the main playback) and no new prefetch spawns. `None` when the
    /// session has already been evicted / unregistered.
    pub(crate) fn streamer_for(
        &self,
        torrent_id: &str,
        file_id: usize,
    ) -> Option<Arc<Streamer>> {
        let sessions = self.lock_sessions();
        sessions
            .values()
            .find(|s| s.torrent_id == torrent_id && s.file_id == file_id)
            .map(|s| Arc::clone(&s.streamer))
    }

    fn lookup(&self, id: &str) -> Option<SessionParts> {
        self.lock_sessions().get(id).map(session_parts_of)
    }
}

/// Decide which live slots a freshly arrived non-probe GET supersedes, cancel
/// exactly those, and install this GET as a new live slot.
///
/// Returns [`InstallOutcome`] carrying the freshly installed slot (as an `Arc`
/// so the served body's reader can update its `live_cursor` and clear the slot
/// on completion) plus `seek_interrupted`, which is `true` only when this GET
/// landed at a genuinely new position far from every live slot (a real content
/// seek).
///
/// A player opens its video and audio tracks (and sometimes a subtitle) as
/// **parallel** `Range` GETs on the same URL. Cancelling every live slot on
/// each new GET (the old single-slot behaviour) makes those tracks kill each
/// other dozens of times per second and the player sits at `00:00/00:00`
/// retrying for minutes. Instead:
///
/// - A new GET whose start is within one readahead window of a live slot's
///   cursor is a **same-position re-fetch** (the player re-opening that track's
///   range): that slot is cancelled and removed, so its bandwidth is not split.
/// - A new GET far from every live slot is a **concurrent new track** (audio
///   arriving while video plays): every live slot is left untouched, so the
///   tracks coexist.
/// - `seek_interrupted` is recorded when the new start is far from every live
///   slot's cursor (a real content seek). It is a **flag only** — it feeds
///   [`should_reset_shield_on_install`] (which separately checks the start
///   offset to reject a `bytes=0-` header re-probe) and the trace log. It
///   NEVER decides cancellation: a far jump over a coexisting low-offset track
///   reads as an interrupt, but killing that track would resurrect the
///   ping-pong this design exists to prevent.
/// - Cancellation is decided purely by byte-overlap: a slot whose served
///   window (centred on its live cursor, or anchored at its open offset for a
///   same-range re-open) competes for the SAME bytes as the incoming read is
///   cancelled; every other track is left untouched so parallel GETs coexist.
/// - Overflow past [`MAX_ACTIVE_PLAYER_STREAMS`] evicts an un-started slot
///   first (a track the player opened but has not read from yet), else the
///   oldest slot.
fn install_player_stream_inner(
    seek: &Arc<Mutex<SeekSession>>,
    start: u64,
    readahead: u64,
) -> InstallOutcome {
    let mut guard = seek.lock().unwrap_or_else(|poisoned| poisoned.into_inner());

    // `seek_interrupted`: the new start is far from EVERY live cursor, i.e. a
    // genuinely new playback position. This is a FLAG ONLY (shield-reset
    // eligibility + tracing); it does NOT drive cancellation. No offset floor
    // is applied on purpose: a low-offset coexisting track (a 5 MB audio slot)
    // must not stop a far jump from reading as an interrupt, and
    // `should_reset_shield_on_install` separately rejects a `bytes=0-` header
    // re-probe by start offset. Computed over ALL pre-existing slots,
    // superseded or not. A first GET on an empty session is never an interrupt
    // (nothing to interrupt).
    let seek_interrupted = !guard.active.is_empty()
        && guard.active.iter().all(|slot| {
            let cursor = slot.live_cursor.load(Ordering::Relaxed);
            start.abs_diff(cursor) > readahead
        });
    if seek_interrupted {
        let sample_cursor = guard.active[0].live_cursor.load(Ordering::Relaxed);
        log::info!(
            target: "EnteiTrace",
            "torrent_seek_interrupt prev_cursor={} start={} readahead={} delta={} is_seek=true",
            sample_cursor,
            start,
            readahead,
            start.abs_diff(sample_cursor)
        );
    }

    // Cancel and remove the slots this GET genuinely competes with for the
    // SAME bytes. Two overlap cases, checked against the incoming read
    // `[start, start + readahead]`:
    //
    // 1. Same-range re-open: the incoming start sits at the slot's open
    //    offset. The player re-opened THAT track's range, so the old stream is
    //    superseded and must be reclaimed even though its cursor has since
    //    advanced far away.
    // 2. Same-position re-fetch: the slot's served window — centred on its
    //    LIVE CURSOR `[cursor - readahead, cursor + readahead]` — overlaps the
    //    incoming read. Centring on the cursor (not the open offset) is what
    //    keeps parallel tracks from killing each other: a `bytes=0-` video that
    //    has advanced to 100 MB and a 5 MB audio track then occupy disjoint
    //    windows (`[84,116) vs [0,21)`) and coexist, instead of the video
    //    treating the audio as a same-bytes competitor and dying.
    //
    // Crucially, `seek_interrupted` does NOT cancel here. A far jump over a
    // coexisting low-offset track is an interrupt (flag) but not a same-bytes
    // conflict, so both tracks survive — that is the whole point of the
    // multi-slot design. A first GET on an empty session has nothing to cancel.
    guard.active.retain(|slot| {
        let cursor = slot.live_cursor.load(Ordering::Relaxed);
        let read_end = start.saturating_add(readahead);
        // 1. Same-range re-open: the incoming start is at (or inside the first
        //    window of) the slot's own open offset.
        let same_range_reopen = start == slot.start;
        // 2. Same-position re-fetch: overlap with the cursor-centred window.
        let coverage_start = cursor.saturating_sub(readahead);
        let coverage_end = cursor.saturating_add(readahead);
        let same_position_refetch = start < coverage_end && read_end > coverage_start;
        if same_range_reopen || same_position_refetch {
            slot.cancel.cancel();
            false
        } else {
            true
        }
    });

    // Overflow: evict beyond the cap. The freshly installed slot is not yet in
    // the list, so make room down to `cap - 1` first. Prefer evicting an
    // UN-STARTED slot (`cursor == start`, a track the player opened but has not
    // read from yet — cheapest to drop, least likely to cause a re-open); if
    // every slot has advanced, fall back to the oldest.
    while guard.active.len() >= MAX_ACTIVE_PLAYER_STREAMS {
        let victim = guard
            .active
            .iter()
            .filter(|slot| slot.live_cursor.load(Ordering::Relaxed) == slot.start)
            .min_by_key(|slot| slot.generation)
            .or_else(|| guard.active.iter().min_by_key(|slot| slot.generation))
            .map(|slot| slot.generation);
        let Some(generation) = victim else {
            break;
        };
        if let Some(evicted) = guard.remove_generation(generation) {
            evicted.cancel.cancel();
        }
    }

    let active = ActivePlayerStream::new(start, readahead);
    guard.active.push(Arc::clone(&active));
    drop(guard);
    InstallOutcome {
        stream: active,
        seek_interrupted,
    }
}

/// The result of installing a non-probe GET as a live main-playback slot.
struct InstallOutcome {
    /// The freshly installed slot, shared with the served body's reader.
    stream: Arc<ActivePlayerStream>,
    /// Whether this install landed at a genuinely new position far from every
    /// live slot (a real content seek).
    seek_interrupted: bool,
}

/// Clear the live playback slot on normal completion / teardown.
///
/// Only the slot whose generation matches `slot.generation` is removed, so a
/// cancelled stream that drains late cannot remove a newer stream's slot.
/// A slot already removed by a superseding install or overflow eviction is
/// simply absent (the removal is a no-op); its `FileStream` was dropped when it
/// was cancelled, so nothing leaks.
fn clear_player_slot_inner(seek: &Arc<Mutex<SeekSession>>, slot: &ActivePlayerStream) {
    let mut guard = seek.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.remove_generation(slot.generation);
}

impl Relay {
    /// The SeekSession install helper (`Relay` method form for call sites that
    /// hold a relay reference).
    fn install_player_stream(
        &self,
        seek: &Arc<Mutex<SeekSession>>,
        start: u64,
        readahead: u64,
    ) -> InstallOutcome {
        install_player_stream_inner(seek, start, readahead)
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
/// `HEAD` is forwarded so it can be answered with headers only (no body, no
/// `SeekSession` mutation), matching the `HEAD` advertised in `CORS_METHODS`.
async fn handle_stream(
    State(relay): State<Arc<Relay>>,
    Path(id): Path<String>,
    method: axum::http::Method,
    headers: HeaderMap,
) -> Response {
    with_cors(stream_file(relay, id, method, headers).await)
}

fn interrupted_response() -> Response {
    (
        seek_interrupted_status(),
        "superseded by a newer seek",
    )
        .into_response()
}

/// Build the header-only `HEAD` response for one served window.
///
/// Carries exactly the status and headers a real `GET` of the same window
/// would, but with an empty body and no torrent stream: `HEAD` only lets the
/// browser size a range request. Split out from [`stream_file`] so it can be
/// unit-tested without a `ManagedTorrent`.
fn head_response(
    status: StatusCode,
    start: u64,
    length: u64,
    file_len: u64,
    mime: &str,
) -> Response {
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
    if let Ok(value) = HeaderValue::from_str(mime) {
        builder = builder.header(header::CONTENT_TYPE, value);
    }
    builder
        .body(Body::empty())
        .unwrap_or_else(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "failed to build relay response",
            )
                .into_response()
        })
}

/// Whether installing a main-playback slot should clear the shield's STRICT
/// hold.
///
/// Only a *real* seek does: a jump further than one readahead window away from
/// the live cursor (`outcome.seek_interrupted`) AND into a genuinely new
/// position (`start > HEADER_PROBE_MAX_BYTES`).
///
/// The `start > HEADER_PROBE_MAX_BYTES` guard stops a header re-probe from
/// clearing the hold: `mpv` re-reads the EBML header with a fresh `bytes=0-`
/// GET several times during a session, and each such open installs a new slot
/// whose start (0) is more than a readahead window behind a cursor that has
/// advanced into the file. That looks like `seek_interrupted`, but it is NOT a
/// content seek — it is the player re-reading the container header — so it
/// must not forgive the accumulated corruption ladder (which would let a
/// hostile swarm reset the shield for free every time `mpv` re-probed). Only a
/// seek past the header region is a real content seek worth forgiving.
fn should_reset_shield_on_install(outcome: &InstallOutcome, start: u64) -> bool {
    outcome.seek_interrupted && start > SHIELD_RESET_MIN_SEEK_OFFSET
}

/// Why a stream could not be opened for a registered session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StreamWait {
    /// The torrent never left `Initializing` inside [`STREAM_INIT_TIMEOUT`].
    Timeout,
    /// The torrent is in an error state or the file is no longer addressable;
    /// no amount of waiting can make it streamable.
    Unavailable,
    /// This GET's live-stream slot was superseded by a newer main-playback
    /// seek; the response should terminate without looking like a torrent
    /// failure (the browser already moved on to the new range).
    Interrupted,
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
///
/// `cancel` aborts the wait the instant a newer main-playback seek supersedes
/// this one (design §3.4 `Atomic stream interrupt`). The probe itself can block
/// on a cold swarm, so it is raced against the token too — otherwise a new
/// seek would have to wait for this stale request to finish before it could
/// start its own stream.
async fn wait_streamable(
    handle: &Arc<ManagedTorrent>,
    file_id: usize,
    cancel: CancellationToken,
) -> Result<(), StreamWait> {
    // `stream()` only succeeds once the storage is open; the error text is
    // deliberately dropped because librqbit's message can carry cache paths and
    // no torrent detail may reach the webview. `readahead = 0` keeps this
    // transient probe from registering a scheduler window — the real stream is
    // opened separately with the tuned readahead. Race it against the cancel
    // token so an interrupted probe does not hold the connection open.
    let probe = tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = handle.clone().stream_with_options(
            file_id,
            librqbit::StreamOptions::with_kind(0, librqbit::StreamKind::Prefetch),
        ) => result.ok(),
    };
    if probe.is_some() {
        return Ok(());
    } else if cancel.is_cancelled() {
        return Err(StreamWait::Interrupted);
    }

    let deadline = tokio::time::Instant::now() + STREAM_INIT_TIMEOUT;
    // Parks until the state changes; an error state can never become
    // streamable, so it fails at once instead of burning the budget. Race the
    // park against the cancel token so a new seek aborts a stale initializer.
    let init = tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = tokio::time::timeout(STREAM_INIT_TIMEOUT, handle.wait_until_initialized()) => Some(result),
    };
    match init {
        None => return Err(StreamWait::Interrupted),
        Some(Ok(Ok(()))) => {}
        Some(Ok(Err(_))) => return Err(StreamWait::Unavailable),
        Some(Err(_)) => return Err(StreamWait::Timeout),
    }

    // Initialization is done. A handful of bounded re-probes covers the short
    // window where storage is still being opened; past that the file is not
    // servable and retrying cannot change it, so stop instead of spinning.
    for _ in 0..STREAM_INIT_MAX_RETRIES {
        let probe = tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            result = handle.clone().stream_with_options(
                file_id,
                librqbit::StreamOptions::with_kind(0, librqbit::StreamKind::Prefetch),
            ) => result.ok(),
        };
        if probe.is_some() {
            return Ok(());
        }
        if cancel.is_cancelled() {
            return Err(StreamWait::Interrupted);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(StreamWait::Timeout);
        }
        // Race the inter-probe sleep so a new seek aborts a stale retry loop
        // instead of waiting out the whole [`STREAM_INIT_RETRY`] interval.
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(StreamWait::Interrupted),
            _ = tokio::time::sleep(STREAM_INIT_RETRY) => {}
        }
    }

    let probe = tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = handle.clone().stream_with_options(
            file_id,
            librqbit::StreamOptions::with_kind(0, librqbit::StreamKind::Prefetch),
        ) => result.ok(),
    };
    if probe.is_some() {
        Ok(())
    } else if cancel.is_cancelled() {
        Err(StreamWait::Interrupted)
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
///
/// Windows are classified (design §3.4): a **probe** (tail Cues / header / void
/// header) opens a [`librqbit::StreamKind::Demand`] stream and leaves the live
/// playback tracking state untouched; any other window is a **main playback**
/// stream that installs itself in the session's [`SeekSession`] (allowing the
/// player's parallel video/audio track GETs to coexist) and cancels only the
/// live slot(s) it genuinely supersedes, marking `seek_interrupted` in the
/// trace log when it landed far from every live cursor.
async fn stream_file(
    relay: Arc<Relay>,
    id: String,
    method: axum::http::Method,
    headers: HeaderMap,
) -> Response {
    let Some(parts) = relay.lookup(&id) else {
        return (StatusCode::NOT_FOUND, "unknown stream session").into_response();
    };
    let SessionParts {
        handle,
        shield,
        responsive: session_responsive,
        file_id,
        mime,
        void_probe_sender,
        void_probe,
        seek,
        streamer,
        void_found,
    } = parts;

    // Read the file length from metadata (no stream allocation, no peer slot)
    // and parse the `Range` **before** waiting on the void-probe, so an invalid
    // range (`416`) or an unaddressable file (`503`) is answered at once and
    // the window's `closed_range` shape is known ahead of classification.
    let Ok(file_len) = handle.with_metadata(|m| {
        m.file_infos
            .get(file_id)
            .map(|fi| fi.len)
            .unwrap_or(0)
    }) else {
        return (unavailable_status(), "torrent stream unavailable").into_response();
    };
    if file_len == 0 {
        return (unavailable_status(), "torrent stream unavailable").into_response();
    }

    // Compute the served window. A missing / malformed `Range` is answered
    // `416` (a media element only ever sends a single valid range).
    //
    // `closed_range` distinguishes a bounded window (`bytes=a-b`, `bytes=-n`)
    // from an open-ended one (`bytes=a-`, or no `Range`): only a closed range
    // can be a metadata probe — see [`is_probe_window`].
    let (start, length, status, closed_range) = if let Some(raw) = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
    {
        let Some(range) = parse_range_header(raw) else {
            return (StatusCode::RANGE_NOT_SATISFIABLE, "unsupported range").into_response();
        };
        let closed = !matches!(range, ByteRange::From(_));
        match resolve_range(range, file_len) {
            Some((range_start, range_len)) => (
                range_start,
                range_len,
                StatusCode::PARTIAL_CONTENT,
                closed,
            ),
            None => {
                return (StatusCode::RANGE_NOT_SATISFIABLE, "range not satisfiable")
                    .into_response()
            }
        }
    } else {
        (0, file_len, StatusCode::OK, false)
    };
    let end = start + length;

    // `HEAD` never touches the `SeekSession` or opens a torrent stream: it only
    // advertises the headers a real `GET` would carry so the browser can size a
    // range request. Serving a full body (and installing a live-stream slot)
    // here would both waste a peer slot and cancel the player's live stream.
    if method == axum::http::Method::HEAD {
        return head_response(status, start, length, file_len, &mime);
    }

    // Resolve whatever the session already knows about the virtual `Void` range.
    // There is deliberately NO clock-based wait here any more: a video MKV whose
    // verdict has not landed yet starts its FIRST main-playback GET's body with
    // an inline judgment (see [`VoidAwareReader`]), so the leading header is
    // judged the moment the swarm delivers it — never degraded to "no fonts" on
    // a timer, and never blocking the HTTP headers (already sent below) either.
    // The RAW channel value (`None` outer = unresolved) is what distinguishes
    // "still judging" from "already resolved to no void", which the flattened
    // view cannot tell apart — both read as no range.
    let void_state = *void_probe.borrow();
    let void = void_state.flatten();

    let readahead = relay.player_readahead_bytes();
    let is_probe = is_probe_window(start, length, file_len, void, closed_range);
    // A probe is pinned as `Demand` with a window clamped to the requested
    // range and the probe ceiling; a main stream uses the tuned readahead.
    let (kind, window) = if is_probe {
        (
            librqbit::StreamKind::Demand,
            length.min(PROBE_DEMAND_MAX_BYTES).min(readahead.max(1)),
        )
    } else {
        (librqbit::StreamKind::Stream, readahead)
    };

    // Main playback streams install themselves in the SeekSession FIRST, so
    // the token that guards `wait_streamable` / `stream_with_options` is the
    // same one a newer seek would cancel. Probes get a throwaway slot whose
    // window matches their (small) `Demand` read.
    let slot = if is_probe {
        ActivePlayerStream::new(start, window)
    } else {
        let outcome = relay.install_player_stream(&seek, start, readahead);
        // `install_player_stream` has already completed and released the `seek`
        // lock by the time it returns, so calling `shield.reset()` here cannot
        // deadlock against it.
        if should_reset_shield_on_install(&outcome, start) {
            // A real seek (design §3.2 / `read.go:282`): clear the STRICT hold
            // so the new position starts from FAST again. `cycle` and the
            // watchdog are preserved — a seek does not forgive repeated
            // corruption, only a clean streak does.
            shield.reset();
            // The seek also invalidates the streamer's goodput ring (the old
            // position's samples say nothing about the new one). The
            // hysteresis verdict is preserved, so a seek does not force the
            // risk ON nor instantly re-enable a suppressed prefetch.
            streamer.reset().await;
            log::debug!(
                target: "EnteiTrace",
                "torrent_seek_slot_replaced file_id={} start={} shield_reset=true cycle={} streamer_reset=true",
                file_id,
                start,
                shield.snapshot().cycle
            );
        }
        outcome.stream
    };
    let cancel = slot.cancel.clone();

    // Hold the request until the torrent can actually serve bytes. Returning
    // `503` here instead is what used to kill playback outright: Chrome stops a
    // media element on the first `503` and never retries it.
    if let Err(wait) = wait_streamable(&handle, file_id, cancel.clone()).await {
        if !is_probe {
            clear_player_slot_inner(&seek, &slot);
        }
        // A superseded slot is not a torrent failure: the browser already moved
        // on to the newer range, so answer the non-fatal `499` and return here
        // rather than falling into the generic `503` arm below.
        if wait == StreamWait::Interrupted {
            return interrupted_response();
        }
        // The message stays generic: no torrent detail may reach the webview.
        return match wait {
            StreamWait::Timeout => {
                (unavailable_status(), "torrent stream still initializing").into_response()
            }
            StreamWait::Unavailable => {
                (unavailable_status(), "torrent stream unavailable").into_response()
            }
            // Already returned above; unreachable, folded into `Unavailable`
            // so the match stays exhaustive without pretending it's a 503.
            StreamWait::Interrupted => {
                (unavailable_status(), "torrent stream unavailable").into_response()
            }
        };
    }

    let opened = tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = handle.clone().stream_with_options(
            file_id,
            // `session_responsive` is decided at register time: a video stream
            // consults `ManagedTorrent::is_responsive_allowed` (driven by this
            // session's `shield`) per piece, so under FAST the
            // `pread_available` fast path can hand back still-unverified bytes
            // the moment they land; under STRICT it waits for `Verified`
            // pieces. A subtitle session registers with `responsive = false`,
            // so it ALWAYS waits for `Verified` pieces — one corrupt byte would
            // otherwise be baked into the rendered subtitle forever.
            librqbit::StreamOptions::with_options(window, kind, session_responsive),
        ) => result.ok(),
    };
    let Some(stream) = opened else {
        if !is_probe {
            clear_player_slot_inner(&seek, &slot);
        }
        // Interrupted: the browser already moved on to the newer range.
        if cancel.is_cancelled() {
            return interrupted_response();
        }
        // The torrent stopped being streamable between the wait and this call
        // (cancelled, removed). The message stays generic.
        return (unavailable_status(), "torrent stream unavailable").into_response();
    };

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

    // A probe never registers a live cursor; a main playback stream shares its
    // slot's cursor and clears the slot on normal completion.
    let tracking = (!is_probe).then(|| TrackingSlot {
        seek: seek.clone(),
        slot: Arc::clone(&slot),
        cursor: Arc::clone(&slot.live_cursor),
    });

    // ARM THE INLINE VOID JUDGMENT. A main-playback GET that (a) starts at byte
    // 0 (the only place a voidable `Attachments` header can be judged from),
    // (b) is NOT a small metadata probe, and (c) belongs to a session whose
    // void is still UNRESOLVED carries the judgment in its own body reader.
    // It reads the leading header (the bytes the player wants anyway), decides
    // after every chunk, publishes the verdict to the session, and hands the
    // judged bytes straight to the player — so the font block is skipped the
    // instant the swarm delivers enough header, with no clock-based fallback to
    // a false "no fonts". Anything already resolved (subtitles, audio, non-MKV,
    // a prior GET's verdict, or the head bootstrap's) skips this entirely.
    let inline_probe = if !is_probe && start == 0 && void_state.is_none() {
        Some(InlineVoidProbe::Pending(PendingVoidProbe {
            file_len,
            buffer: Vec::with_capacity(VOID_INLINE_PROBE_BYTES),
            drain: 0,
            safe_upto: 0,
            eof: false,
            sender: void_probe_sender.clone(),
            void_found,
        }))
    } else {
        None
    };

    // The streamer (design §3.3) samples the live cursor as the playhead and
    // the reader's served-byte counter as its goodput, so every served byte
    // feeds through a counting reader. On a probe (a metadata read, not
    // playback) the mirror and the counter are simply not wired: the playhead
    // does not move and the bytes do not count as goodput.
    let body = Body::from_stream(ReaderStream::with_capacity(
        CountingReader {
            inner: void_aware_stream(
                stream,
                start,
                end,
                void,
                tracking,
                inline_probe,
                VoidSource::Shared {
                    sender: void_probe_sender,
                    receiver: void_probe,
                },
            ),
            served: streamer.served_handle(),
            playhead: streamer.playhead_handle(),
            mirror_playhead: !is_probe,
            slot_cursor: Arc::clone(&slot.live_cursor),
        },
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

/// Split a registered [`Session`] into the parts a GET needs, without holding
/// the sessions lock. Hoisted as a helper to keep [`Relay::lookup`] clean and
/// decouple sessions lock lifetime from body setup. Testing of the flag mapping
/// (video responsive vs subtitle non-responsive) is performed directly via
/// [`register_flags`].
fn session_parts_of(session: &Session) -> SessionParts {
    SessionParts {
        handle: session.handle.clone(),
        shield: Arc::clone(&session.shield),
        responsive: session.responsive,
        file_id: session.file_id,
        mime: session.mime.clone(),
        void_probe_sender: session.void_probe.clone(),
        void_probe: session.void_probe.subscribe(),
        seek: Arc::clone(&session.seek),
        streamer: Arc::clone(&session.streamer),
        void_found: session.void_found.clone(),
    }
}

/// Handle from `relay.lookup` splitting a session into the parts a GET needs
/// without holding the sessions lock.
struct SessionParts {
    /// Live torrent handle backing the session.
    handle: Arc<ManagedTorrent>,
    /// This session's FAST↔STRICT gate, shared with the torrent's
    /// `on_corruption` callback and the `ManagedTorrent` responsive latch.
    shield: Arc<AdaptiveShield>,
    /// Whether this session's streams may use the responsive (unverified-byte)
    /// fast path (video) or must wait for `Verified` pieces (subtitle).
    responsive: bool,
    file_id: usize,
    mime: String,
    /// Sender half of the session's `void_probe` channel, kept alongside the
    /// `Receiver` in [`SessionParts`] so `stream_file` can resolve the session
    /// to `Some(None)` ONCE when its bounded wait times out (see the wait site
    /// in [`stream_file`]).
    void_probe_sender: watch::Sender<Option<Option<VirtualVoidRange>>>,
    void_probe: watch::Receiver<Option<Option<VirtualVoidRange>>>,
    /// Shared handle to the session's live main-playback tracking state.
    /// `Arc` so the served body's reader can clear its slot after the handler
    /// future has returned (the body outlives `stream_file`).
    seek: Arc<Mutex<SeekSession>>,
    /// This session's streamer, for served-byte / playhead bumping and the
    /// `prefetch_paused` mirror.
    streamer: Arc<Streamer>,
    /// Fired (at most once) when this session's inline void judgment resolves
    /// to `Found`, so the RELAY can fire the first-`Cluster` prefetch too. See
    /// [`VoidFoundCallback`].
    void_found: Option<VoidFoundCallback>,
}

/// Shared cursor-tracking bookkeeping handed to a main playback body's reader.
struct TrackingSlot {
    seek: Arc<Mutex<SeekSession>>,
    slot: Arc<ActivePlayerStream>,
    /// Same `Arc` as `slot.live_cursor`, hoisted for a cheap atomic store.
    cursor: Arc<AtomicU64>,
}

impl Drop for TrackingSlot {
    fn drop(&mut self) {
        // Normal completion (reader reached `end`, browser finished the range,
        // or the response was dropped): clear the slot so a later real seek
        // falls back to the last observed `live_cursor`. Generation guard in
        // `clear_player_slot` keeps a cancelled stream from removing a newer
        // slot that superseded it.
        clear_player_slot_inner(&self.seek, &self.slot);
    }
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
    /// The void range in force for this reader, resolved lazily through
    /// [`VoidSource`] on the first read. `None` simply means "no void" (the
    /// common case: subtitles, audio, non-MKV, or an already-resolved video).
    void: VoidSource,
    /// Inline void judgment for the FIRST body read of a main-playback GET.
    /// `Some` while the void is still unresolved and this reader owns the
    /// judgment; drained to `None` as soon as the verdict lands (locally or
    /// via the shared channel).
    probe: Option<InlineVoidProbe>,
    /// Whether `stream` has been seeked to the start of the real segment the
    /// cursor currently sits in. Reset when the cursor crosses into a new
    /// real segment so exactly one seek is issued per segment.
    positioned: bool,
    /// Wall-clock ms (relative to process start) at which the current
    /// `poll_complete` wait for the segment seek began. Latched on the first
    /// poll of a seek and cleared when it lands, so a wait that spans many
    /// polls is measured end-to-end (see `relay_void_exit_wait`).
    seek_wait_start_ms: Option<u128>,
    /// Live main-playback cursor tracking (`None` for a probe window, which
    /// must never move `playhead_off`).
    tracking: Option<TrackingSlot>,
    /// The live slot's cancellation token. Poll of this future enforces the
    /// forced-interrupt contract: as soon as a newer seek cancels the slot, the
    /// next `poll_read` returns `Interrupted` and drops `stream` (freeing its
    /// peer slot) instead of waiting for the torrent to produce a byte.
    cancel: CancellationToken,
    cancelled_fut: Pin<Box<WaitForCancellationFutureOwned>>,
}

/// Callback fired when a session's void verdict resolves to `Found` (a huge
/// `Attachments` block was detected and skipped).
///
/// Wired from `torrent.rs` at `register` time so the RELAY's inline probe can
/// fire the first-`Cluster` prefetch too (not just the background head
/// bootstrap): the inline probe is the primary path — it judges from the bytes
/// the player's own first GET is already pulling, so it usually wins the race
/// against the bootstrap. Without it the prefetch would only ever start on the
/// slower bootstrap path. A `None` (every non-video session, and any session
/// whose container cannot carry a voidable block) is a no-op, so the existing
/// [`VoidSource::publish`] behaviour is untouched.
pub(crate) type VoidFoundCallback = Arc<dyn Fn(VirtualVoidRange) + Send + Sync>;

/// Where a body reader obtains its virtual-`Void` range.
///
/// Two implementations: a fixed range (`Static`, the historical behaviour and
/// what every non-video session uses) and the session's live watch channel
/// (`Shared`), which lets the reader observe a verdict the background head
/// bootstrap publishes concurrently with this GET's own inline judgment.
enum VoidSource {
    Static(Option<VirtualVoidRange>),
    Shared {
        sender: watch::Sender<Option<Option<VirtualVoidRange>>>,
        receiver: watch::Receiver<Option<Option<VirtualVoidRange>>>,
    },
}

impl VoidSource {
    /// The void range currently in force, consulting the shared channel when
    /// this reader is wired to one. `None` = no void.
    fn snapshot(&self) -> Option<VirtualVoidRange> {
        match self {
            VoidSource::Static(void) => *void,
            VoidSource::Shared { receiver, .. } => receiver.borrow().flatten(),
        }
    }

    /// Publish a freshly decided void range to the session so later GETs and
    /// seeks resolve instantly. A no-op on a static source (which is only ever
    /// already-resolved). The inline judgment calls this the moment it decides,
    /// so every OTHER GET on this session (and any seek) picks the verdict up
    /// with zero wait. Whoever publishes first wins, exactly as the watch
    /// channel guarantees.
    fn publish(&self, resolved: Option<VirtualVoidRange>) {
        if let VoidSource::Shared { sender, .. } = self {
            sender.send_replace(Some(resolved));
        }
    }
}

impl From<Option<VirtualVoidRange>> for VoidSource {
    fn from(void: Option<VirtualVoidRange>) -> Self {
        VoidSource::Static(void)
    }
}

/// State of the FIRST-body-read inline void judgment a main-playback reader
/// carries while the session's void is still unresolved.
enum InlineVoidProbe {
    /// Still judging. See [`PendingVoidProbe`] for the staged-byte model.
    Pending(PendingVoidProbe),
    /// The inline judgment decided there is nothing to void, hit its prefix
    /// budget, or drained a `Found` window: the reader now serves real bytes
    /// through the plain void-aware path.
    Retired,
}

/// State of the FIRST-body-read inline void judgment a main-playback reader
/// carries while the session's void is still unresolved.
///
/// The bytes read to judge with are the window's own leading bytes (the header
/// always precedes any voidable `Attachments`), so they are staged here and
/// handed to the player untouched — nothing is fetched twice and none is
/// discarded. `drain` tracks how many staged bytes are already out the door;
/// `safe_upto` bounds how far ahead of the verdict we may drain (never past a
/// detected font block). The stream cursor is ahead of `self.cursor` by exactly
/// `buffer.len() - drain` while draining.
struct PendingVoidProbe {
    file_len: u64,
    buffer: Vec<u8>,
    /// Staged bytes already handed to the player.
    drain: usize,
    /// `buffer[0..safe_upto]` is provably real (before any voidable block);
    /// the reader may never drain past this.
    safe_upto: usize,
    /// The real stream hit EOF (a tiny file with no font block at all); stop
    /// reading, drain what is left, then retire the probe.
    eof: bool,
    sender: watch::Sender<Option<Option<VirtualVoidRange>>>,
    /// Fired once when the inline judgment resolves to `Found` (see
    /// [`VoidFoundCallback`]). Consumed on fire so it can never fire twice.
    void_found: Option<VoidFoundCallback>,
}

/// Wall-clock milliseconds since the Unix epoch, for the `relay_void_exit_wait`
/// diagnostic (so the logged duration lines up with the trace timestamps).
fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis())
        .unwrap_or(0)
}

impl<S> VoidAwareReader<S> {
    // The cancellation check lives inline in `poll_read` (both the fast
    // `is_cancelled` bail and the `cancelled_fut.as_mut().poll(cx)` arm) so a
    // cancelled slot fails on the very first poll *and* on the poll that finds
    // the underlying stream Pending.
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin> VoidAwareReader<S> {
    /// The real (non-void) run the cursor currently sits in, if any.
    fn real_segment_at(
        &self,
        pos: u64,
        void: Option<VirtualVoidRange>,
    ) -> Option<(u64, u64)> {
        let Some(v) = void else {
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
        // Forced interrupt (design §3.4): a newer main-playback seek cancelled
        // this slot, so fail fast and drop `stream` (freeing its peer slot)
        // rather than waiting on a piece that is no longer needed.
        if self.cancel.is_cancelled() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "seek interrupted",
            )));
        }
        // INLINE VOID JUDGMENT: while a main-playback GET at the very start of the
        // file is still judging whether a huge `Attachments` block exists, read
        // the leading header here (the same bytes the player wants anyway) and
        // decide after every chunk. The verdict lands the moment the swarm
        // delivers enough header — a slow swarm only delays it, it can never
        // degrade it to a false "no fonts". The staged bytes are handed to the
        // player untouched, so nothing is fetched twice. While this path is
        // active the void is provably not yet reached (every voidable
        // `Attachments` sits after the header), so serving real bytes is safe.
        loop {
            // Take the probe out so it can drive `self` without aliasing it.
            // The reader is `Unpin` (every field is), so `as_mut().get_mut()`
            // yields `&mut Self` without consuming the `Pin`.
            let reader = self.as_mut().get_mut();
            let Some(probe) = reader.probe.take() else {
                return reader.poll_unpin(cx, buf);
            };
            match probe {
                InlineVoidProbe::Retired => return reader.poll_unpin(cx, buf),
                InlineVoidProbe::Pending(mut pending) => {
                    let outcome = pending.poll(reader, cx, buf);
                    match outcome {
                        PollOutcome::Filled => {
                            self.probe = Some(InlineVoidProbe::Pending(pending));
                            return std::task::Poll::Ready(Ok(()));
                        }
                        PollOutcome::Pending => {
                            self.probe = Some(InlineVoidProbe::Pending(pending));
                            return std::task::Poll::Pending;
                        }
                        PollOutcome::Interrupted => {
                            // Slot superseded: drop the probe (and its peer
                            // slot with it) and fail the body now.
                            return std::task::Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::Interrupted,
                                "seek interrupted",
                            )));
                        }
                        PollOutcome::Error(err) => return std::task::Poll::Ready(Err(err)),
                        // Judgment landed (None / Found drained / budget
                        // exhausted) and every safe staged byte is out. Loop
                        // with the probe retired into the normal path.
                        PollOutcome::Retired => {
                            self.probe = Some(InlineVoidProbe::Retired);
                        }
                    }
                }
            }
        }
    }
}

/// Outcome of one inline-probe poll step.
enum PollOutcome {
    /// The caller's buffer received drained bytes; the body stays open.
    Filled,
    /// The stream is still fetching header bytes; park the body.
    Pending,
    /// A newer seek cancelled this slot.
    Interrupted,
    /// The probe retired and produced no byte this poll; the caller continues
    /// into the normal void-aware path.
    Retired,
    Error(std::io::Error),
}

impl PendingVoidProbe {
    /// Drive one poll step of the inline void judgment against the reader's
    /// underlying torrent stream. The reader's own `poll_unpin` continues the
    /// normal path after retirement; while pending, this method owns the read.
    fn poll<S>(
        &mut self,
        reader: &mut VoidAwareReader<S>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> PollOutcome
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin,
    {
        // The reader is `Unpin`, so `&mut reader.stream` is a valid `Pin`.
        // 1) Drain any already-staged, provably-safe bytes into the caller's
        //    buffer first. `safe_upto` never advances past a detected font
        //    block, so a `Found` verdict never leaks a font byte.
        let staged = self.buffer.len().min(self.safe_upto);
        if self.drain < staged {
            let room = buf.remaining();
            if room == 0 {
                return PollOutcome::Filled;
            }
            let take = (staged - self.drain).min(room);
            buf.put_slice(&self.buffer[self.drain..self.drain + take]);
            self.drain += take;
            reader.cursor += take as u64;
            if let Some(tracking) = reader.tracking.as_ref() {
                tracking.cursor.store(reader.cursor, Ordering::Relaxed);
            }
            return PollOutcome::Filled;
        }

        // 2) Nothing left to drain. If EOF was seen, everything judged real is
        //    out and there is nothing more to read: retire.
        if self.eof {
            return PollOutcome::Retired;
        }

        // 3) Prefix cap reached without a decisive verdict: defer to the
        //    background head bootstrap WITHOUT a false "no fonts". Everything
        //    staged was judged `NeedMore`-safe (never inside a font block), so
        //    mark it safe, drain on the recursion below, then retire.
        if self.buffer.len() >= VOID_INLINE_PROBE_BYTES {
            self.safe_upto = self.buffer.len();
            self.eof = true;
            return self.poll(reader, cx, buf);
        }

        // Read one more header chunk into the staging buffer and judge it.
        // `poll_read` signals EOF by leaving the buffer empty, NOT by a count:
        // a `Ready(Ok(()))` return still means "some bytes landed" whenever
        // `filled().len() > 0`. Treating every `Ok` as EOF (the old bug) made
        // any partial 1 KiB / 4 KiB fill retire the probe as if the file had
        // ended, releasing the font block before the verdict could land.
        let want = VOID_INLINE_PROBE_CHUNK.min(VOID_INLINE_PROBE_BYTES - self.buffer.len());
        let mut chunk = vec![0u8; want];
        let mut readbuf = tokio::io::ReadBuf::new(&mut chunk);
        let read = match std::pin::Pin::new(&mut reader.stream)
            .poll_read(cx, &mut readbuf)
        {
            std::task::Poll::Ready(Ok(())) => readbuf.filled().len(),
            std::task::Poll::Ready(Err(err)) => return PollOutcome::Error(err),
            std::task::Poll::Pending => {
                if reader.cancel.is_cancelled()
                    || reader.cancelled_fut.as_mut().poll(cx).is_ready()
                {
                    return PollOutcome::Interrupted;
                }
                return PollOutcome::Pending;
            }
        };
        if read == 0 {
            self.eof = true;
        }
        self.buffer.extend_from_slice(&chunk[..read]);

        // Judge whatever we now hold. `detect_large_attachments` walks absolute
        // file offsets, so the prefix starting at byte 0 is exactly the leading
        // header it expects.
        match mkv::detect_large_attachments(&self.buffer, self.file_len) {
            mkv::AttachmentsVerdict::Found(range) => {
                self.sender.send_replace(Some(Some(range)));
                reader.void.publish(Some(range));
                // The RELAY's inline probe won the void race: fire the
                // first-`Cluster` prefetch too (not just the background head
                // bootstrap). `take()` guarantees at-most-once — a later poll
                // (the recursion below re-enters `poll`) finds `None` and is a
                // no-op. Spawned inline (it self-spawns its own task), so the
                // prefetch races ahead of the player with zero added latency.
                if let Some(void_found) = self.void_found.take() {
                    void_found(range);
                }
                log::info!(
                    target: "EnteiTrace",
                    "relay_inline_void verdict=found start={} end={} judged_bytes={}",
                    range.start,
                    range.end,
                    self.buffer.len()
                );
                // Everything before the block is real and safe to hand over;
                // anything staged beyond it is a font byte and is discarded by
                // never draining past `safe_upto`. Retire afterwards: the
                // normal path re-seeks through the (now virtual) void.
                self.safe_upto = range.start.min(self.buffer.len() as u64) as usize;
                self.eof = true;
                self.poll(reader, cx, buf)
            }
            mkv::AttachmentsVerdict::DefinitelyNone => {
                self.sender.send_replace(Some(None));
                reader.void.publish(None);
                log::info!(
                    target: "EnteiTrace",
                    "relay_inline_void verdict=none judged_bytes={}",
                    self.buffer.len()
                );
                self.safe_upto = self.buffer.len();
                self.eof = true;
                self.poll(reader, cx, buf)
            }
            mkv::AttachmentsVerdict::NeedMore => {
                // Not enough header yet. Everything staged is before the first
                // Cluster (or mid-header), so it is real and safe to hand over;
                // the verdict itself waits for more bytes.
                self.safe_upto = self.buffer.len();
                self.poll(reader, cx, buf)
            }
        }
    }
}

impl<S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin> VoidAwareReader<S> {
    /// The normal void-aware read path (serve real / void bytes from the shared
    /// void source), reached once the inline judgment has retired.
    fn poll_unpin(
        &mut self,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let void = self.void.snapshot();
        let pos = self.cursor;
        match self.real_segment_at(pos, void) {
            None => {
                // Serve void bytes from memory: a 9-byte Void header at the
                // void start, then zero padding. Never touches the torrent.
                let Some(v) = void else {
                    return std::task::Poll::Ready(Ok(()));
                };
                let void_end = v.end.min(self.end);
                let cap = buf.remaining().min((void_end - pos) as usize);
                let n = self.write_void_bytes(buf, pos, v, cap);
                self.cursor += n as u64;
                if let Some(tracking) = self.tracking.as_ref() {
                    tracking.cursor.store(self.cursor, Ordering::Relaxed);
                }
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
                    // Measure how long crossing into this real run blocks on
                    // the missing pieces at its start (e.g. the byte right
                    // after the 75 MiB `Attachments` void). `poll_complete` may
                    // return `Pending` across many polls, so the start is
                    // latched once and only logged when the seek lands. A wait
                    // > 100 ms means the player sat on a pending piece here —
                    // surfaced as `relay_void_exit_wait` so the actual cost of
                    // the void is visible in the trace instead of inferred.
                    if self.seek_wait_start_ms.is_none() {
                        self.seek_wait_start_ms = Some(now_ms());
                    }
                    match S::poll_complete(std::pin::Pin::new(&mut self.stream), cx) {
                        std::task::Poll::Ready(result) => {
                            let result = result?;
                            if let Some(started) = self.seek_wait_start_ms.take() {
                                let waited = now_ms().saturating_sub(started);
                                if waited > 100 {
                                    log::trace!(
                                        target: "EnteiTrace",
                                        "relay_void_exit_wait ms={waited} seg_start={seg_start} pos={result}"
                                    );
                                }
                            }
                            self.positioned = true;
                        }
                        std::task::Poll::Pending => return std::task::Poll::Pending,
                    }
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
                        std::task::Poll::Pending => {
                            // Forced interrupt while the torrent is parked on a
                            // missing piece: poll the cancellation future and,
                            // if a newer seek fired, return `Interrupted` so the
                            // Axum body ends and `stream` is dropped now instead
                            // of waiting for a byte that will never come.
                            if self.cancel.is_cancelled()
                                || self.cancelled_fut.as_mut().poll(cx).is_ready()
                            {
                                return std::task::Poll::Ready(Err(std::io::Error::new(
                                    std::io::ErrorKind::Interrupted,
                                    "seek interrupted",
                                )));
                            }
                            return std::task::Poll::Pending;
                        }
                    }
                };
                buf.advance(taken);
                self.cursor += taken as u64;
                if let Some(tracking) = self.tracking.as_ref() {
                    tracking.cursor.store(self.cursor, Ordering::Relaxed);
                }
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
/// Thin [`AsyncRead`] + [`AsyncSeek`] wrapper that counts every byte it hands
/// to the player (the streamer's goodput) and mirrors the live cursor into the
/// streamer's playhead on a main playback stream.
///
/// A probe (`mirror_playhead == false`) still counts its bytes — they are
/// served from the torrent — but does not move the playhead mirror, so the
/// monitor keeps tracking the real main playback position. On a probe the
/// served count is harmless: the goodput ring reads it as a one-off burst and
/// the risk gate is unchanged.
struct CountingReader<R> {
    inner: R,
    /// Streamer goodput counter (served bytes since the last monitor tick).
    served: Arc<AtomicU64>,
    /// Streamer playhead mirror.
    playhead: Arc<AtomicU64>,
    /// Whether this reader drives the playhead mirror (main playback only).
    mirror_playhead: bool,
    /// The live slot's cursor, the authoritative playhead source.
    slot_cursor: Arc<AtomicU64>,
}

impl<R: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for CountingReader<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let polled = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let std::task::Poll::Ready(Ok(())) = &polled {
            let n = (buf.filled().len() - before) as u64;
            if n > 0 {
                self.served.fetch_add(n, Ordering::Relaxed);
            }
            if self.mirror_playhead {
                self.playhead.store(
                    self.slot_cursor.load(Ordering::Relaxed),
                    Ordering::Relaxed,
                );
            }
        }
        polled
    }
}

impl<R: tokio::io::AsyncSeek + Unpin> tokio::io::AsyncSeek for CountingReader<R> {
    fn start_seek(self: Pin<&mut Self>, position: std::io::SeekFrom) -> std::io::Result<()> {
        Pin::new(&mut self.get_mut().inner).start_seek(position)
    }

    fn poll_complete(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<u64>> {
        Pin::new(&mut self.get_mut().inner).poll_complete(cx)
    }
}

fn void_aware_stream<S>(
    stream: S,
    start: u64,
    end: u64,
    _void: Option<VirtualVoidRange>,
    tracking: Option<TrackingSlot>,
    inline_probe: Option<InlineVoidProbe>,
    void_source: VoidSource,
) -> VoidAwareReader<S>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin + Send + 'static,
{
    let cancel = tracking
        .as_ref()
        .map(|t| t.slot.cancel.clone())
        .unwrap_or_default();
    let cancelled_fut = Box::pin(cancel.clone().cancelled_owned());
    VoidAwareReader {
        stream,
        cursor: start,
        end,
        void: void_source,
        probe: inline_probe,
        positioned: false,
        seek_wait_start_ms: None,
        tracking,
        cancel,
        cancelled_fut,
    }
}

#[cfg(test)]
fn void_aware_stream_for_test<S>(
    stream: S,
    start: u64,
    end: u64,
    void: Option<VirtualVoidRange>,
    tracking: Option<TrackingSlot>,
) -> VoidAwareReader<S>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin + Send + 'static,
{
    void_aware_stream(
        stream,
        start,
        end,
        void,
        tracking,
        None,
        VoidSource::Static(void),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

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
            seek_interrupted_status(),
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
        // (`Interrupted` is deliberately excluded: a superseded GET is answered
        // with the non-fatal `499`, tested separately below.)
        for wait in [StreamWait::Timeout, StreamWait::Unavailable] {
            assert_eq!(unavailable_status(), StatusCode::SERVICE_UNAVAILABLE);
            let response = match wait {
                StreamWait::Timeout => {
                    (unavailable_status(), "torrent stream still initializing").into_response()
                }
                StreamWait::Unavailable | StreamWait::Interrupted => {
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
        let reader = void_aware_stream_for_test(FakeFile::new(file.clone()), 0, 4048, Some(void), None);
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
        let reader = void_aware_stream_for_test(FakeFile::new(file.clone()), 1003, 4048, Some(void), None);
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
        let reader = void_aware_stream_for_test(FakeFile::new(file.clone()), 1000, 2000, Some(void), None);
        let got = read_all(reader).await;
        assert_eq!(got.len(), 1000);
        assert_eq!(got[0], 0xEC);
        assert!(got[9..].iter().all(|b| *b == 0));
    }

    #[tokio::test]
    async fn void_reader_without_void_passes_bytes_through() {
        let file: Vec<u8> = (0u64..4096).map(|i| (i % 251) as u8).collect();
        let reader = void_aware_stream_for_test(FakeFile::new(file.clone()), 512, 2048, None, None);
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
        let reader = void_aware_stream_for_test(FakeFile::new(file.clone()), 3048, 4048, Some(void), None);
        let got = read_all(reader).await;
        assert_eq!(got, &file[3048..4048]);
    }

    /// A [`FakeFile`] that releases at most `max_chunk` bytes per `poll_read`,
    /// no matter how much room the caller offers. Real torrent downloads and
    /// the OS page cache routinely hand back a short read (1–4 KiB) long before
    /// the requested 16 KiB, so this reproduces the partial-fill shape the
    /// inline void judgment must survive.
    struct PartialReadFile {
        data: Vec<u8>,
        pos: usize,
        max_chunk: usize,
    }

    impl PartialReadFile {
        fn new(data: Vec<u8>, max_chunk: usize) -> Self {
            Self {
                data,
                pos: 0,
                max_chunk,
            }
        }
    }

    impl tokio::io::AsyncRead for PartialReadFile {
        fn poll_read(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            let this = self.get_mut();
            let remaining = this.data.len().saturating_sub(this.pos);
            if remaining == 0 {
                // Genuine EOF: hand back an empty buffer.
                return std::task::Poll::Ready(Ok(()));
            }
            let n = buf.remaining().min(remaining).min(this.max_chunk);
            buf.put_slice(&this.data[this.pos..this.pos + n]);
            this.pos += n;
            // A SHORT read is still `Ready(Ok(()))` with a partially-filled
            // buffer — never `Pending`, and only `filled().len() == 0` is EOF.
            std::task::Poll::Ready(Ok(()))
        }
    }

    impl tokio::io::AsyncSeek for PartialReadFile {
        fn start_seek(
            self: std::pin::Pin<&mut Self>,
            position: std::io::SeekFrom,
        ) -> std::io::Result<()> {
            let this = self.get_mut();
            let std::io::SeekFrom::Start(n) = position else {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "unsupported seek",
                ));
            };
            if n as usize > this.data.len() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "seek out of range",
                ));
            }
            this.pos = n as usize;
            Ok(())
        }

        fn poll_complete(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<u64>> {
            std::task::Poll::Ready(Ok(self.get_mut().pos as u64))
        }
    }

    /// `EBML` header + `Segment` whose only top-level child is an `Attachments`
    /// element of `attachments_payload_len` bytes (a 1 MiB+ font block), laid
    /// out the way [`mkv::detect_large_attachments`] walks it: absolute offsets
    /// from file byte 0.
    fn mkv_with_attachments(attachments_payload_len: usize) -> Vec<u8> {
        // These mirror the private `elem`/`size_vint` helpers in mkv's tests.
        fn size_vint(value: usize) -> Vec<u8> {
            let mut bytes = vec![0x01u8];
            bytes.extend_from_slice(&(value as u64).to_be_bytes()[1..]);
            bytes
        }
        fn elem(id: &[u8], payload: &[u8]) -> Vec<u8> {
            let mut bytes = id.to_vec();
            bytes.extend_from_slice(&size_vint(payload.len()));
            bytes.extend_from_slice(payload);
            bytes
        }
        let ebml = elem(
            &[0x1A, 0x45, 0xDF, 0xA3],
            &elem(&[0x42, 0x82], b"matroska"),
        );
        let attachments = elem(&[0x19, 0x41, 0xA4, 0x69], &vec![0u8; attachments_payload_len]);
        let segment = elem(&[0x18, 0x53, 0x80, 0x67], &attachments);
        let mut file = ebml;
        file.extend_from_slice(&segment);
        file
    }

    #[tokio::test]
    async fn inline_void_probe_survives_partial_reads_and_finds_fonts() {
        // The bug: `poll_read` returned a byte count of 0 on every `Ok(())`, so
        // the very first short fill (1 KiB here) looked like EOF. The probe
        // retired having judged only 1 KiB, `detect_large_attachments` said
        // `NeedMore`, and the void stayed unresolved — streaming the whole font
        // block. With the fix the probe keeps accumulating across the short
        // reads until the `Found` verdict lands and the void is published.
        const KIB: usize = 1024;
        const ATTACH_PAYLOAD: usize = 1024 * KIB; // 1 MiB, >= LARGE_ATTACHMENTS_MIN
        let file = mkv_with_attachments(ATTACH_PAYLOAD);
        let file_len = file.len() as u64;

        // The verdict must land on the accumulated prefix.
        let expected = match mkv::detect_large_attachments(&file, file_len) {
            mkv::AttachmentsVerdict::Found(range) => range,
            other => panic!("fixture should be a Found file, got {other:?}"),
        };
        // The font block starts after the leading header (EBML + Segment),
        // never at 0.
        assert!(expected.start > 0 && expected.start < expected.end);

        // Arm a live inline probe (start == 0, void unresolved) on a file that
        // only ever returns 1 KiB per poll. A `bytes=0-` main-playback window.
        let (sender, receiver) = watch::channel(None);
        let reader = void_aware_stream(
            PartialReadFile::new(file.clone(), KIB),
            0,
            file_len,
            None,
            None,
            Some(InlineVoidProbe::Pending(PendingVoidProbe {
                file_len,
                buffer: Vec::with_capacity(VOID_INLINE_PROBE_BYTES),
                drain: 0,
                safe_upto: 0,
                eof: false,
                sender: sender.clone(),
                void_found: None,
            })),
            VoidSource::Shared {
                sender: sender.clone(),
                receiver,
            },
        );

        let got = read_all(reader).await;

        // The verdict must have published the Found range to the session.
        let published = sender
            .borrow()
            .expect("inline probe must resolve the void");
        assert_eq!(published, Some(expected));

        // Total byte count is preserved: the void is filled in, never dropped.
        assert_eq!(got.len() as u64, file_len);

        // Every byte before the font block is the real header, byte-exact.
        assert_eq!(&got[..expected.start as usize], &file[..expected.start as usize]);

        // `safe_upto` must stop exactly at `range.start`: the Void header sits
        // at the block start and NOTHING beyond it (a font byte) is ever served.
        let void_header = expected.void_header();
        assert_eq!(&got[expected.start as usize..expected.start as usize + VOID_HEADER_LEN], &void_header);
        assert!(
            got[expected.start as usize + VOID_HEADER_LEN..expected.end as usize]
                .iter()
                .all(|b| *b == 0),
            "the font payload must be zeroed, never streamed"
        );
    }

    #[tokio::test]
    async fn inline_void_probe_fires_found_callback_once() {
        // The relay's inline void probe is the PRIMARY path that lands a
        // `Found` verdict, so it must fire the first-`Cluster` prefetch callback
        // exactly once. A missing / double fire would either never warm the
        // first cluster (a second playback stall) or spawn duplicate prefetch
        // streams contending for the swarm's bandwidth.
        const KIB: usize = 1024;
        const ATTACH_PAYLOAD: usize = 1024 * KIB; // 1 MiB, >= LARGE_ATTACHMENTS_MIN
        let file = mkv_with_attachments(ATTACH_PAYLOAD);
        let file_len = file.len() as u64;
        let expected = match mkv::detect_large_attachments(&file, file_len) {
            mkv::AttachmentsVerdict::Found(range) => range,
            other => panic!("fixture should be a Found file, got {other:?}"),
        };
        // Sanity: the fixture is a real voidable file (block after the header).
        assert!(expected.start > 0 && expected.start < expected.end);

        let (sender, receiver) = watch::channel(None);
        let calls = Arc::new(AtomicUsize::new(0));
        let callback_calls = Arc::clone(&calls);
        let reader = void_aware_stream(
            PartialReadFile::new(file.clone(), KIB),
            0,
            file_len,
            None,
            None,
            Some(InlineVoidProbe::Pending(PendingVoidProbe {
                file_len,
                buffer: Vec::with_capacity(VOID_INLINE_PROBE_BYTES),
                drain: 0,
                safe_upto: 0,
                eof: false,
                sender: sender.clone(),
                void_found: Some(Arc::new(move |_range| {
                    callback_calls.fetch_add(1, Ordering::SeqCst);
                })),
            })),
            VoidSource::Shared {
                sender: sender.clone(),
                receiver,
            },
        );

        let _ = read_all(reader).await;

        // The callback fired EXACTLY once — the `take()` on the probe's slot
        // means the recursive re-entry after the verdict cannot fire it again.
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "the Found callback must fire exactly once"
        );
    }

    // --- Tail probe / header probe classification (design §3.4) -------------

    #[test]
    fn tail_zone_follows_the_clamped_formula() {
        const MIB: u64 = 1024 * 1024;
        const GIB: u64 = 1024 * MIB;
        // Large files: `clamp(file_len / 20, 64 MiB, 2 GiB)` and never more
        // than `file_len / 4`.
        // 4 GiB / 20 = 209_715_200 bytes.
        assert_eq!(tail_zone_bytes(4 * GIB), 214_748_364);
        assert_eq!(tail_zone_bytes(GIB), 64 * MIB);
        assert_eq!(tail_zone_bytes(512 * MIB), 64 * MIB);
        // Very large files cap at 2 GiB.
        assert_eq!(tail_zone_bytes(100 * GIB), 2 * GIB);
        // Small files cap the zone at `file_len / 4`, so a tail probe can only
        // ever be a tiny window (far below [`TAIL_PROBE_MAX_BYTES`]).
        assert_eq!(tail_zone_bytes(8 * MIB), 2 * MIB);
        assert_eq!(tail_zone_bytes(1024), 256);
        // Only a degenerate `file_len < 4` has `file_len / 4 == 0`.
        assert_eq!(tail_zone_bytes(3), 0);
    }

    #[test]
    fn small_tail_range_is_a_probe_and_large_seek_is_not() {
        const MIB: u64 = 1024 * 1024;
        let file_len = 4 * 1024 * MIB;
        let tail = tail_zone_bytes(file_len);
        // A small window inside the tail zone is a tail probe (closed range).
        assert!(is_probe_window(file_len - tail, 1024, file_len, None, true));
        assert!(is_probe_window(
            file_len.saturating_sub(tail),
            TAIL_PROBE_MAX_BYTES,
            file_len,
            None,
            true
        ));
        // A suffix range lands in the tail zone and is a closed range.
        assert!(is_probe_window(
            file_len - 2 * MIB,
            2 * MIB,
            file_len,
            None,
            true
        ));
        // A large seek inside the tail zone is NOT a probe (> 4 MiB now).
        assert!(!is_probe_window(
            file_len.saturating_sub(tail),
            TAIL_PROBE_MAX_BYTES + 1,
            file_len,
            None,
            true
        ));
        // A large seek in the middle is never a probe.
        assert!(!is_probe_window(file_len / 2, 32 * MIB, file_len, None, true));
        // An open-ended read of the same tail window is continuous playback,
        // never a probe, even though the window is small.
        assert!(!is_probe_window(file_len - tail, 1024, file_len, None, false));
    }

    #[test]
    fn open_ended_requests_are_never_probes() {
        const MIB: u64 = 1024 * 1024;
        // 1) A tiny file (< 2 MiB): `bytes=0-` is a real playback start, not a
        //    header probe, even though its whole-file window is under the probe
        //    ceiling. No `Range` at all behaves the same way.
        let tiny = 3 * MIB / 2;
        assert!(!is_probe_window(0, tiny, tiny, None, false));
        assert!(is_probe_window(0, tiny, tiny, None, true)); // closed full read is a header probe
        // 2) A large file: an open-ended tail seek `bytes=<tail_zone>-` is a
        //    real seek that must interrupt the live stream, not a probe.
        let file_len = 8 * 1024 * MIB;
        let tail = tail_zone_bytes(file_len);
        assert!(!is_probe_window(file_len - tail, tail, file_len, None, false));
        // ...but the same window as a closed range is a probe.
        assert!(is_probe_window(file_len - tail, 1024, file_len, None, true));
    }

    #[test]
    fn head_request_builds_headers_without_touching_the_session() {
        const MIB: u64 = 1024 * 1024;
        let (relay, seek) = new_relay();
        // A partial window, as a media element's `HEAD` would report.
        let response = head_response(
            StatusCode::PARTIAL_CONTENT,
            1024,
            4 * MIB,
            64 * MIB,
            "video/x-matroska",
        );
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        let headers = response.headers();
        assert_eq!(
            headers
                .get(header::ACCEPT_RANGES)
                .and_then(|v| v.to_str().ok()),
            Some("bytes")
        );
        assert_eq!(
            headers
                .get(header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
            Some("bytes 1024-4195327/67108864")
        );
        assert_eq!(
            headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()),
            Some("4194304")
        );
        // `HEAD` must leave the `SeekSession` untouched: no slot is installed.
        assert!(seek.lock().unwrap().active.is_empty());
        // The relay's live-session map is likewise untouched.
        assert_eq!(relay.sessions.lock().unwrap().len(), 0);
    }

    #[test]
    fn header_probe_and_void_header_probe_are_probes() {
        const MIB: u64 = 1024 * 1024;
        let file_len = 64 * MIB;
        // Small closed range at byte 0 (EBML header re-read).
        assert!(is_probe_window(0, 2 * MIB, file_len, None, true));
        // But an open-ended `bytes=0-` style full-file GET is a real playback.
        assert!(!is_probe_window(0, file_len, file_len, None, false));
        // A small closed window ending inside / at a void is a void-header probe.
        let void = VirtualVoidRange {
            start: 10 * MIB,
            end: 50 * MIB,
        };
        assert!(is_probe_window(
            10 * MIB - 1024,
            2048,
            file_len,
            Some(void),
            true
        ));
        // A small window wholly inside the void is a probe too.
        assert!(is_probe_window(20 * MIB, 1024, file_len, Some(void), true));
        // A big window spanning past the void end is a real seek.
        assert!(!is_probe_window(
            10 * MIB - 1024,
            40 * MIB + 2048,
            file_len,
            Some(void),
            true
        ));
        // An open-ended read starting at the void header is continuous
        // playback, never a probe.
        assert!(!is_probe_window(
            10 * MIB - 1024,
            40 * MIB + 2048,
            file_len,
            Some(void),
            false
        ));
    }

    // --- SeekSession state transitions -------------------------------------

    fn new_relay() -> (Arc<Relay>, Arc<Mutex<SeekSession>>) {
        let seek = Arc::new(Mutex::new(SeekSession::default()));
        let relay = Arc::new(Relay {
            base_url: "http://127.0.0.1:1".into(),
            sessions: Mutex::new(HashMap::new()),
            counter: AtomicU64::new(0),
            player_readahead_bytes: AtomicU64::new(16 * 1024 * 1024),
        });
        (relay, seek)
    }

    #[test]
    fn real_seek_supersedes_a_same_position_slot_and_installs_a_new_one() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        // A video-track slot opened deep in the file (past the header region).
        let first = relay
            .install_player_stream(&seek, 83 * 1024 * 1024, readahead)
            .stream;
        assert!(!first.cancel.is_cancelled());
        // The live stream advances well past its start via its cursor.
        first.live_cursor.store(500 * 1024 * 1024, Ordering::Relaxed);
        // A fresh GET back at 83 MB is a same-position re-fetch: the start is
        // more than one readahead behind the advanced cursor (→ seek
        // interrupt) and past the header region, but within one window of a
        // slot parked there, so that slot is superseded and replaced.
        let outcome = relay
            .install_player_stream(&seek, 83 * 1024 * 1024, readahead);
        assert!(outcome.seek_interrupted, "a distant start must be recorded as a seek");
        // The superseded slot is cancelled.
        assert!(first.cancel.is_cancelled());
        assert_eq!(
            outcome.stream.live_cursor.load(Ordering::Relaxed),
            83 * 1024 * 1024
        );
        // The new slot's generation differs, so the cancelled old stream can
        // never clear the new slot on a late drain.
        assert_ne!(first.generation, outcome.stream.generation);
        // Only the current generation may clear the slot.
        clear_player_slot_inner(&seek, &first);
        assert_eq!(seek.lock().unwrap().active.len(), 1);
        assert!(seek
            .lock()
            .unwrap()
            .active
            .first()
            .is_some_and(|a| a.generation == outcome.stream.generation));
        clear_player_slot_inner(&seek, &outcome.stream);
        assert!(seek.lock().unwrap().active.is_empty());
    }

    #[test]
    fn concurrent_track_gets_coexist_without_cancelling_each_other() {
        // THE regression this multi-slot design fixes: mpv opens its video and
        // audio tracks as parallel `Range` GETs at distant offsets. Each new
        // track installs its own slot WITHOUT cancelling the other, so the
        // tracks stop killing each other dozens of times a second.
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        // Video track opens at 83 MB.
        let video = relay
            .install_player_stream(&seek, 83 * 1024 * 1024, readahead)
            .stream;
        // Audio track at 5 MB: far beyond one readahead window from the video
        // cursor, so a concurrent track, not a re-fetch. It must NOT cancel the
        // video slot.
        let audio = relay
            .install_player_stream(&seek, 5 * 1024 * 1024, readahead)
            .stream;
        assert!(
            !video.cancel.is_cancelled(),
            "audio arrival must not kill the video slot"
        );
        assert!(!audio.cancel.is_cancelled());
        {
            let guard = seek.lock().unwrap();
            let active = &guard.active;
            assert_eq!(active.len(), 2, "both tracks must be live concurrently");
            assert!(active.iter().any(|s| s.generation == video.generation));
            assert!(active.iter().any(|s| s.generation == audio.generation));
        }
        // A third track (a subtitle) far outside the video's read coverage
        // `[83MB - ra, 83MB + 2*ra]` coexists too.
        let subtitle = relay
            .install_player_stream(&seek, 900 * 1024 * 1024, readahead)
            .stream;
        assert!(!video.cancel.is_cancelled());
        assert!(!audio.cancel.is_cancelled());
        assert!(!subtitle.cancel.is_cancelled());
        assert_eq!(seek.lock().unwrap().active.len(), 3);
    }

    #[test]
    fn overflow_past_the_cap_evicts_the_oldest_slot() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let mut slots = Vec::new();
        for i in 0..MAX_ACTIVE_PLAYER_STREAMS {
            // Distant offsets so none supersedes another.
            let offset = i as u64 * 300 * 1024 * 1024;
            slots.push(
                relay.install_player_stream(&seek, offset, readahead)
                    .stream,
            );
        }
        assert_eq!(
            seek.lock().unwrap().active.len(),
            MAX_ACTIVE_PLAYER_STREAMS
        );
        // One more distant track pushes past the cap: the OLDEST (lowest
        // generation) is evicted and cancelled, the rest survive.
        let oldest = slots[0].clone();
        let fresh = relay
            .install_player_stream(&seek, 999 * 1024 * 1024 * 1024, readahead)
            .stream;
        assert!(
            oldest.cancel.is_cancelled(),
            "overflow must evict the oldest slot"
        );
        assert!(!fresh.cancel.is_cancelled());
        for slot in &slots[1..] {
            assert!(
                !slot.cancel.is_cancelled(),
                "non-oldest slots must survive overflow"
            );
        }
        let guard = seek.lock().unwrap();
        let active = &guard.active;
        assert_eq!(active.len(), MAX_ACTIVE_PLAYER_STREAMS);
        assert!(!active
            .iter()
            .any(|s| s.generation == oldest.generation));
        assert!(active.iter().any(|s| s.generation == fresh.generation));
    }

    #[test]
    fn far_seek_over_low_offset_costream_is_flagged_but_tracks_coexist() {
        // BLOCKER + HIGH regression (plan B): a far jump over a low-offset
        // coexisting track (5 MB audio) must still read as a seek INTERRUPT
        // (so the shield eligibility flag stays honest), but the interruption
        // must NOT cancel the streams it flies over — video and audio occupy
        // disjoint cursor-centred windows, so they coexist. Cancelling them
        // here would resurrect the exact ping-pong this design removes.
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        // `bytes=0-` video that has silently advanced deep into the file...
        let video = relay.install_player_stream(&seek, 0, readahead).stream;
        video.live_cursor.store(200 * 1024 * 1024, Ordering::Relaxed);
        // ...plus a low-offset audio track still parked near the file start.
        let audio = relay
            .install_player_stream(&seek, 5 * 1024 * 1024, readahead)
            .stream;
        assert!(!video.cancel.is_cancelled() && !audio.cancel.is_cancelled());
        // A far jump lands far from EVERY cursor => recorded as a real seek...
        let outcome = relay.install_player_stream(&seek, 900 * 1024 * 1024, readahead);
        assert!(outcome.seek_interrupted, "a jump past a 5 MB co-stream is still a seek");
        // ...but neither stale track is a same-bytes competitor, so BOTH
        // survive the interrupt and the three tracks coexist.
        assert!(!video.cancel.is_cancelled(), "a seek flag must not kill a coexisting video slot");
        assert!(!audio.cancel.is_cancelled(), "a seek flag must not kill a coexisting audio slot");
        {
            let guard = seek.lock().unwrap();
            assert_eq!(guard.active.len(), 3);
        }
        clear_player_slot_inner(&seek, &outcome.stream);
    }

    #[test]
    fn same_range_reopen_supersedes_an_advanced_slot_even_when_far_from_its_cursor() {
        // A player re-opening a track's OWN range (same start) supersedes that
        // slot even though its cursor has advanced far away (so the
        // cursor-centred window no longer overlaps): the old stream is
        // competing for the same bytes and must be reclaimed.
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let video = relay.install_player_stream(&seek, 0, readahead).stream;
        video.live_cursor.store(500 * 1024 * 1024, Ordering::Relaxed);
        let reopened = relay.install_player_stream(&seek, 0, readahead);
        assert!(video.cancel.is_cancelled(), "a same-range re-open must cancel the old stream");
        assert_eq!(seek.lock().unwrap().active.len(), 1);
        clear_player_slot_inner(&seek, &reopened.stream);
    }

    #[test]
    fn overflow_prefers_evicting_an_unstarted_slot_over_the_oldest_advanced_one() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        // Oldest slot is the only one that has already advanced its cursor; the
        // rest are un-started (`cursor == start`).
        let advanced = relay.install_player_stream(&seek, 0, readahead).stream;
        advanced.live_cursor.store(400 * 1024 * 1024, Ordering::Relaxed);
        let mut unstarted = Vec::new();
        for i in 1..MAX_ACTIVE_PLAYER_STREAMS {
            unstarted.push(
                relay.install_player_stream(&seek, i as u64 * 300 * 1024 * 1024, readahead)
                    .stream,
            );
        }
        assert_eq!(seek.lock().unwrap().active.len(), MAX_ACTIVE_PLAYER_STREAMS);
        // Overflow: the advanced-but-oldest slot must SURVIVE, an un-started one
        // goes instead (cheapest to drop, least likely to force a re-open).
        let fresh = relay
            .install_player_stream(&seek, 999 * 1024 * 1024 * 1024, readahead)
            .stream;
        assert!(!advanced.cancel.is_cancelled(), "an advanced slot must not be the victim while an un-started one exists");
        assert!(!fresh.cancel.is_cancelled());
        let evicted = unstarted.iter().filter(|s| s.cancel.is_cancelled()).count();
        assert_eq!(evicted, 1, "exactly one un-started slot is evicted");
        assert_eq!(seek.lock().unwrap().active.len(), MAX_ACTIVE_PLAYER_STREAMS);
        assert!(seek.lock().unwrap().active.iter().any(|s| s.generation == advanced.generation));
    }

    #[test]
    fn session_teardown_cancels_every_concurrent_slot() {
        // Session teardown (eviction / unregister) must cancel ALL live slots
        // at once, not just one.
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let video = relay
            .install_player_stream(&seek, 83 * 1024 * 1024, readahead)
            .stream;
        let audio = relay
            .install_player_stream(&seek, 5 * 1024 * 1024, readahead)
            .stream;
        assert!(!video.cancel.is_cancelled() && !audio.cancel.is_cancelled());
        seek.lock().unwrap().cancel_all();
        assert!(video.cancel.is_cancelled());
        assert!(audio.cancel.is_cancelled());
        assert!(seek.lock().unwrap().active.is_empty());
    }

    #[test]
    fn continued_read_supersedes_slot_without_seek_interrupt() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let first = relay.install_player_stream(&seek, 0, readahead).stream;
        first.live_cursor.store(1024, Ordering::Relaxed);
        // A start inside the live window is a continuation, not a seek.
        let outcome = relay.install_player_stream(&seek, 1024, readahead);
        // Not recorded / counted as a seek interrupt.
        assert!(!outcome.seek_interrupted);
        // ...but the superseded slot is still cancelled (no leaked stream),
        // because media players never resume a range GET mid-response.
        assert!(first.cancel.is_cancelled());
        // A fresh same-position GET replaces the slot, so the new cursor is
        // anchored at its own start even when the start lies inside the window.
        let active = seek
            .lock()
            .unwrap()
            .active
            .first()
            .cloned()
            .unwrap();
        assert_ne!(active.generation, first.generation);
        assert_eq!(active.live_cursor.load(Ordering::Relaxed), 1024);
    }

    #[test]
    fn cancel_and_unregister_and_eviction_cancel_the_live_slot() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let slot = relay.install_player_stream(&seek, 0, readahead).stream;
        assert!(!slot.cancel.is_cancelled());
        // Cancellation is the observable effect of unregister / eviction / teardown.
        slot.cancel.cancel();
        assert!(slot.cancel.is_cancelled(), "teardown must cancel the live slot");
    }

    #[test]
    fn subtitle_session_registers_non_responsive_and_video_responsive() {
        // LOW-6: the `responsive` flag a session is registered with must survive
        // `Relay::register` → `Session` → `session_parts_of` (the mapping
        // `Relay::lookup` serves a GET from). A video session opens responsive
        // (unverified-byte fast path, shield-gated); a subtitle session must open
        // NON-responsive so one corrupt byte can never be baked into the rendered
        // subtitle.
        //
        // The register-time flags come from the pure `register_flags`
        // (`Relay::register` builds the `Session` straight from them), so pinning
        // that function fixes the same path the relay serves a GET through — and
        // it needs no `ManagedTorrent`, which has no public test constructor. The
        // `session_parts_of` mapping itself is a trivial field copy exercised by
        // every live-`register`-driven test.
        // Subtitle: no void-probe (`probe_void = false`) and non-responsive.
        let subtitle = register_flags(false, false);
        assert_eq!(
            subtitle,
            RegisterFlags {
                initial_void: Some(None),
                responsive: false
            }
        );
        // Video: void-probe pending (`probe_void = true`) and responsive.
        let video = register_flags(true, true);
        assert_eq!(
            video,
            RegisterFlags {
                initial_void: None,
                responsive: true
            }
        );
    }

    #[test]
    fn real_seek_resets_the_shield_but_a_header_reprobe_does_not() {
        // BLOCKER regression (relay `shield.reset()` firing condition): only a
        // real content seek clears the STRICT hold. A header re-probe (a fresh
        // `bytes=0-` GET whose start is 0, more than a readahead behind a cursor
        // that has advanced) is `seek_interrupted` but must NOT reset the shield —
        // otherwise every `mpv` header re-read would forgive the corruption ladder
        // for free.
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();

        // Advance the live cursor deep into the file, as if playback had settled.
        let first = relay.install_player_stream(&seek, 0, readahead).stream;
        first.live_cursor.store(500 * 1024 * 1024, Ordering::Relaxed);

        // A header re-probe: start == 0, far behind the cursor => seek_interrupted
        // is recorded, but `should_reset_shield_on_install` must reject it.
        let header_reprobe = relay.install_player_stream(&seek, 0, readahead);
        assert!(header_reprobe.seek_interrupted, "a distant start is a seek interrupt");
        assert!(header_reprobe.stream.live_cursor.load(Ordering::Relaxed) == 0);
        assert!(
            !should_reset_shield_on_install(&header_reprobe, 0),
            "a `bytes=0-` header re-probe must NOT reset the shield"
        );

        // Move the cursor deep again, then do a real content seek past the header
        // region: this one must reset.
        header_reprobe.stream.live_cursor.store(500 * 1024 * 1024, Ordering::Relaxed);
        let real_seek = relay.install_player_stream(&seek, 100 * 1024 * 1024, readahead);
        assert!(real_seek.seek_interrupted);
        assert!(
            should_reset_shield_on_install(&real_seek, 100 * 1024 * 1024),
            "a real content seek past the header must reset the shield"
        );

        // A seek whose start is still inside the header region (<= 2 MiB) is a
        // header probe, not a content seek, even though it interrupted.
        let header_seek = relay.install_player_stream(&seek, HEADER_PROBE_MAX_BYTES, readahead);
        assert!(!should_reset_shield_on_install(&header_seek, HEADER_PROBE_MAX_BYTES),
            "a seek at the header boundary must not reset");
        // One byte past the boundary is a content seek.
        assert!(should_reset_shield_on_install(&header_seek, HEADER_PROBE_MAX_BYTES + 1),
            "a seek just past the header boundary must reset");
    }

    #[test]
    fn continued_read_does_not_reset_the_shield() {
        // A continuation (start inside the live window) is not a seek at all, so
        // the shield must never be reset for one.
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let first = relay.install_player_stream(&seek, 0, readahead).stream;
        first.live_cursor.store(1024, Ordering::Relaxed);
        let continuation = relay.install_player_stream(&seek, 1024, readahead);
        assert!(!continuation.seek_interrupted);
        assert!(
            !should_reset_shield_on_install(&continuation, 1024),
            "a continued read must not reset the shield"
        );
    }

    // --- VoidAwareReader forced interrupt ----------------------------------

    /// A stream standing in for a `librqbit::FileStream` blocked on a missing
    /// piece: a seek completes instantly (returning the position, exactly like
    /// `FileStream::poll_complete`), but the read itself never finishes. That
    /// split is what lets `VoidAwareReader` reach its `poll_read → Pending →
    /// cancelled_fut` registration — the real interrupt-relevant path.
    struct PendingStream {
        pos: u64,
    }

    impl PendingStream {
        fn new() -> Self {
            Self { pos: 0 }
        }
    }

    impl tokio::io::AsyncRead for PendingStream {
        fn poll_read(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
            _buf: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Pending
        }
    }

    impl tokio::io::AsyncSeek for PendingStream {
        fn start_seek(
            self: std::pin::Pin<&mut Self>,
            position: std::io::SeekFrom,
        ) -> std::io::Result<()> {
            let this = self.get_mut();
            this.pos = match position {
                std::io::SeekFrom::Start(n) => n,
                // Only `Start` is used by `VoidAwareReader`.
                _ => this.pos,
            };
            Ok(())
        }

        fn poll_complete(
            self: std::pin::Pin<&mut Self>,
            _cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<std::io::Result<u64>> {
            // Mirrors `FileStream::poll_complete`: the position is known at
            // once, so the reader proceeds to the (pending) read that parks.
            std::task::Poll::Ready(Ok(self.get_mut().pos))
        }
    }

    #[tokio::test]
    async fn cancelled_slot_interrupts_a_pending_read_immediately() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let slot = relay.install_player_stream(&seek, 0, readahead).stream;
        let tracking = TrackingSlot {
            seek: Arc::clone(&seek),
            slot: Arc::clone(&slot),
            cursor: Arc::clone(&slot.live_cursor),
        };
        let reader = void_aware_stream_for_test(PendingStream::new(), 0, 4096, None, Some(tracking));
        let cancel = slot.cancel.clone();

        // Cancel BEFORE reading: the very first `poll_read` must fail fast with
        // `Interrupted` rather than parking on the pending stream.
        cancel.cancel();
        let mut reader = reader;
        let mut buf = [0u8; 16];
        let mut read_buf = tokio::io::ReadBuf::new(&mut buf);
        let result = tokio::io::AsyncRead::poll_read(
            std::pin::Pin::new(&mut reader),
            &mut noop_cx(),
            &mut read_buf,
        );
        match result {
            std::task::Poll::Ready(Err(err)) => {
                assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
            }
            other => panic!("expected Interrupted, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn cancel_during_a_pending_read_interrupts_the_next_poll() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let slot = relay.install_player_stream(&seek, 0, readahead).stream;
        let tracking = TrackingSlot {
            seek: Arc::clone(&seek),
            slot: Arc::clone(&slot),
            cursor: Arc::clone(&slot.live_cursor),
        };
        let mut reader = void_aware_stream_for_test(PendingStream::new(), 0, 4096, None, Some(tracking));
        let cancel = slot.cancel.clone();

        let counting = CountingWaker::new();
        let mut buf = [0u8; 16];
        let mut read_buf = tokio::io::ReadBuf::new(&mut buf);
        // First poll parks (stream is Pending, no cancel yet) and registers the
        // cancellation future with our counting waker.
        let result = tokio::io::AsyncRead::poll_read(
            std::pin::Pin::new(&mut reader),
            &mut counting.cx(),
            &mut read_buf,
        );
        assert!(matches!(result, std::task::Poll::Pending));
        assert_eq!(counting.woke_count.load(Ordering::SeqCst), 0);

        // Now a seek cancels the slot. This must fire the waker we handed to the
        // cancellation future — the Axum body task is woken so the response
        // tears down (and the `FileStream` drops) at once.
        cancel.cancel();
        let woke = counting.woke_count.load(Ordering::SeqCst);
        assert!(woke > 0, "cancel must wake the registered task, woke={woke}");

        // The next poll must return Interrupted immediately.
        let result = tokio::io::AsyncRead::poll_read(
            std::pin::Pin::new(&mut reader),
            &mut counting.cx(),
            &mut read_buf,
        );
        match result {
            std::task::Poll::Ready(Err(err)) => {
                assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
            }
            other => panic!("expected Interrupted after cancel, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn tracking_slot_updates_the_live_cursor_on_read() {
        let (relay, seek) = new_relay();
        let readahead = relay.player_readahead_bytes();
        let slot = relay.install_player_stream(&seek, 0, readahead).stream;
        let tracking = TrackingSlot {
            seek: Arc::clone(&seek),
            slot: Arc::clone(&slot),
            cursor: Arc::clone(&slot.live_cursor),
        };
        let file: Vec<u8> = (0u64..4096).map(|i| (i % 251) as u8).collect();
        let mut reader = void_aware_stream_for_test(FakeFile::new(file.clone()), 0, 4096, None, Some(tracking));
        let mut buf = [0u8; 100];
        // A read of 100 bytes must advance the shared cursor by exactly 100.
        tokio::io::AsyncReadExt::read_exact(&mut reader, &mut buf)
            .await
            .unwrap();
        assert_eq!(slot.live_cursor.load(Ordering::Relaxed), 100);
    }

    fn noop_cx() -> std::task::Context<'static> {
        // A context with no waker: `poll_read` on a `PendingStream` never needs
        // to wake, and the cancellation future reports readiness via the token
        // flag itself.
        std::task::Context::from_waker(std::task::Waker::noop())
    }

    /// A `Context` whose waker counts how many times it was woken.
    ///
    /// Used to prove the forced-interrupt contract: when a live stream is
    /// cancelled while its underlying `FileStream` is parked in `Poll::Pending`,
    /// the reader must have registered the cancellation future with *this* task's
    /// waker and fired it, so the Axum body's task wakes and tears down at once.
    struct CountingWaker {
        woke_count: Arc<AtomicUsize>,
        waker: std::task::Waker,
    }

    impl CountingWaker {
        fn new() -> Self {
            let woke_count = Arc::new(AtomicUsize::new(0));
            let inner = Arc::new(CountingWakerInner {
                woke_count: Arc::clone(&woke_count),
            });
            Self {
                woke_count,
                waker: std::task::Waker::from(inner),
            }
        }

        fn cx(&self) -> std::task::Context<'_> {
            std::task::Context::from_waker(&self.waker)
        }
    }

    impl std::task::Wake for CountingWakerInner {
        fn wake(self: Arc<Self>) {
            self.woke_count.fetch_add(1, Ordering::SeqCst);
        }
    }

    struct CountingWakerInner {
        woke_count: Arc<AtomicUsize>,
    }

    /// A superseded (interrupted) GET is answered with the non-fatal `499`, not
    /// `503`: the browser has already moved on to the newer range, so a media
    /// failure code would be misleading.
    #[test]
    fn interrupted_wait_answers_non_fatal_499() {
        assert_eq!(interrupted_response().status(), seek_interrupted_status());
        assert_eq!(seek_interrupted_status(), StatusCode::from_u16(499).unwrap());
    }

}
